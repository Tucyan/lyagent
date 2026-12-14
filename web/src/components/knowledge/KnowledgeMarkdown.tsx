import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultUrlTransform, type Components } from "react-markdown";
import { RichMarkdown } from "../RichMarkdown.js";

const SLIDE_IMAGE_PATTERN = /^#slide-([a-f0-9]{64}\.(?:png|jpe?g|gif|webp))$/;

interface ZoomedImage {
  src: string;
  alt: string;
  trigger?: HTMLElement | null;
}

const LightboxContext = createContext<((image: ZoomedImage) => void) | undefined>(undefined);
const InsideLinkContext = createContext(false);

const KnowledgeLink: NonNullable<Components["a"]> = ({ node: _node, children, ...props }) => (
  <InsideLinkContext.Provider value={true}>
    <a {...props}>{children}</a>
  </InsideLinkContext.Provider>
);

const KnowledgePreviewImage: NonNullable<Components["img"]> = ({ node: _node, className, onError, ...props }) => {
  const openLightbox = useContext(LightboxContext);
  const insideLink = useContext(InsideLinkContext);
  const [failedSrc, setFailedSrc] = useState<string>();
  const src = typeof props.src === "string" ? props.src : "";
  const label = props.alt?.trim() || "";

  if (!src || src.startsWith("#")) {
    return <span className="kl-slide-image-missing">{label ? `[附图不可用：${label}]` : "[附图不可用]"}</span>;
  }

  if (failedSrc === src) {
    const isSlideImage = src.includes("/slide-images/");
    return (
      <span className="kl-slide-image-missing" role="status">
        {isSlideImage
          ? `图片未找到（${label || "幻灯片附图"}，PPTX 插图仅在原导入课程中可用）`
          : `图片加载失败（${label || "附图"}）`}
      </span>
    );
  }

  const alt = label || "课程资料附图";
  const imageElement = (
    <img
      {...props}
      src={src}
      alt={alt}
      className={[className, "kl-slide-image"].filter(Boolean).join(" ")}
      onError={(event) => {
        setFailedSrc(src);
        onError?.(event);
      }}
    />
  );

  if (insideLink) return imageElement;

  return (
    <button
      type="button"
      className="kl-slide-image-trigger"
      title="点击放大查看原图"
      aria-label={`放大查看 ${alt}`}
      onClick={(event) => openLightbox?.({ src, alt, trigger: event.currentTarget })}
    >
      {imageElement}
    </button>
  );
};

const knowledgeComponents: Components = { a: KnowledgeLink, img: KnowledgePreviewImage };

export function KnowledgeMarkdown({ courseId, children }: { courseId: string; children: string }) {
  const [zoomed, setZoomed] = useState<ZoomedImage>();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);

  const openLightbox = useCallback((image: ZoomedImage) => {
    lastTriggerRef.current = image.trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setZoomed(image);
  }, []);

  const closeLightbox = useCallback(() => {
    setZoomed(undefined);
    const trigger = lastTriggerRef.current;
    lastTriggerRef.current = null;
    if (trigger?.isConnected) trigger.focus();
  }, []);

  useEffect(() => {
    setZoomed(undefined);
    lastTriggerRef.current = null;
  }, [courseId]);

  useEffect(() => {
    if (!zoomed) return;
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeLightbox();
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusables = [
          ...dialogRef.current.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ];
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables.at(-1)!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [zoomed, closeLightbox]);

  const urlTransform = useCallback(
    (url: string, key: string) => {
      const slide = SLIDE_IMAGE_PATTERN.exec(url);
      if (key === "src" && slide) return `/api/courses/${encodeURIComponent(courseId)}/slide-images/${slide[1]}`;
      return defaultUrlTransform(url);
    },
    [courseId],
  );

  return (
    <LightboxContext.Provider value={openLightbox}>
      <RichMarkdown urlTransform={urlTransform} components={knowledgeComponents}>
        {children}
      </RichMarkdown>
      {zoomed &&
        createPortal(
          <div
            className="kl-image-lightbox-backdrop"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) closeLightbox();
            }}
          >
            <div
              ref={dialogRef}
              className="kl-image-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label="图片放大预览"
            >
              <div className="kl-image-lightbox-bar">
                <span className="kl-image-lightbox-title" title={zoomed.alt}>
                  {zoomed.alt}
                </span>
                <div className="kl-image-lightbox-actions">
                  <a href={zoomed.src} target="_blank" rel="noreferrer">
                    新窗口打开
                  </a>
                  <button
                    ref={closeButtonRef}
                    type="button"
                    className="kl-image-lightbox-close"
                    aria-label="关闭大图预览"
                    onClick={closeLightbox}
                  >
                    ×
                  </button>
                </div>
              </div>
              <div className="kl-image-lightbox-body">
                <img src={zoomed.src} alt={zoomed.alt} />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </LightboxContext.Provider>
  );
}
