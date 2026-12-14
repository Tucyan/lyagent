import { apiErrorFromResponse, apiFetch, withJsonHeaders } from "../../lib/api.js";
import { binaryMaterial } from "../../pages/knowledge-library-model.js";

export async function knowledgeRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response);
  const body = await response.text();
  return (body ? JSON.parse(body) : null) as T;
}

export async function prepareMaterials(
  files: FileList | File[],
  requestCourseId: string,
  showProgress: (message: string) => void,
) {
  const selected = [...files];
  const directMdFiles = selected.filter((file) => /\.(?:md|markdown)$/i.test(file.name));
  const convertibleFiles = selected.filter((file) => binaryMaterial.test(file.name) || /\.txt$/i.test(file.name));
  if (!directMdFiles.length && !convertibleFiles.length) {
    throw new Error("未选择有效的资料文件（支持 .md、.markdown、.txt、.docx、.pptx、.pdf）");
  }
  showProgress(convertibleFiles.length ? "正在转换文档并整理资料…" : "正在读取并整理资料…");
  const preparedFiles = await Promise.all(
    directMdFiles.map(async (file) => ({
      relativePath: ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name).replaceAll(
        "\\",
        "/",
      ),
      content: await file.text(),
    })),
  );
  if (convertibleFiles.length > 0) {
    const form = new FormData();
    for (const file of convertibleFiles) {
      const relPath = (
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
      ).replaceAll("\\", "/");
      form.append("file", file, relPath);
    }
    const response = await apiFetch(`/api/courses/${requestCourseId}/convert-documents`, {
      method: "POST",
      body: form,
    });
    if (!response.ok) throw await apiErrorFromResponse(response, "文档转换失败");
    const converted = (await response.json()) as { files: Array<{ relativePath: string; content: string }> };
    preparedFiles.push(...converted.files);
  }
  return { files: preparedFiles };
}
