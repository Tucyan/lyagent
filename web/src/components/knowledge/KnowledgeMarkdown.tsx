import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { defaultUrlTransform, type Components } from "react-markdown";
import { RichMarkdown } from "../RichMarkdown.js";

const SLIDE_IMAGE_PATTERN = /^#slide-([a-f0-9]{64}\.(?:png|jpe?g|gif|webp))$/;

interface ZoomedImage {
  src: string;
  alt: string;
}

const LightboxContext = createContext<((image: ZoomedImage) => void) | undefined>(undefined);

const KnowledgePreviewImage: NonNullable<Components["img"]> = ({ node: _node, className, onError, ...props }) => {
  const openLightbox = useContext(LightboxContext);
  const [failedSrc, setFailedSrc] = useState<string>();
  const src = typeof props.src === "string" ? props.src : "";
  const label = props.alt?.trim() || "";

  if (!src || src.startsWith("#")) {
    if (SLIDE_IMAGE_PATTERN.test(src)) {
      return <span className="kl-slide-image-missing">{label ? `[附图：${label}]` : "[附图]"}</span>;
    }
    return <span className="kl-slide-image-missing">{label ? `[附图不可用：${label}]` : "[附图不可用]"}</span>;
  }

  if (failedSrc === src) {
    return (
      <span className="kl-slide-image-missing" role="status">
        图片未找到（{label || "幻灯片附图"}，PPTX 插图仅在原导入课程中可用）
      </span>
    );
  }

  const alt = label || "课程资料附图";
  return (
    <button
      type="button"
      className="kl-slide-image-trigger"
      title="点击放大查看原图"
      aria-label={`放大查看 ${alt}`}
      onClick={() => openLightbox?.({ src, alt })}
    >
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
    </button>
  );
};

const knowledgeComponents: Components = { img: KnowledgePreviewImage };

export function KnowledgeMarkdown({ courseId, children }: { courseId: string; children: string }) {
  const [zoomed, setZoomed] = useState<ZoomedImage>();

  useEffect(() => {
    if (!zoomed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setZoomed(undefined);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [zoomed]);

  const urlTransform = useCallback(
    (url: string, key: string) => {
      const slide = SLIDE_IMAGE_PATTERN.exec(url);
      if (key === "src" && slide) return `/api/courses/${encodeURIComponent(courseId)}/slide-images/${slide[1]}`;
      return defaultUrlTransform(url);
    },
    [courseId],
  );

  return (
    <LightboxContext.Provider value={setZoomed}>
      <RichMarkdown urlTransform={urlTransform} components={knowledgeComponents}>
        {children}
      </RichMarkdown>
      {zoomed &&
        createPortal(
          <div
            className="kl-image-lightbox-backdrop"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setZoomed(undefined);
            }}
          >
            <div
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
                    type="button"
                    className="kl-image-lightbox-close"
                    aria-label="关闭大图预览"
                    onClick={() => setZoomed(undefined)}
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
