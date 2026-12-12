import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { setup, multipartWithAssets } from "../../support/grading-api.js";

describe("grading API", () => {
  it("uploads a Markdown report with nested image assets and a manifest", async () => {
    const { app, assignmentId } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=assets" },
      payload: multipartWithAssets("assets", {
        assignmentId,
        rubricVersion: "1",
        studentName: "",
        studentNumber: "",
        submissionTitle: "共享图片报告",
        assetManifest: JSON.stringify(["assets/charts/chart.png"]),
      }, {
        filename: "20260001_张晓明_共享图片报告.md",
        bytes: Buffer.from("# 报告\n\n![图表](assets/charts/chart.png)\n"),
      }, [{ filename: "chart.png", bytes: pngHeader }]),
    });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({ studentName: "张晓明", studentNumber: "20260001" });
    const asset = await app.inject({
      method: "GET",
      url: `/api/grading/sessions/${response.json().id}/assets/charts/chart.png`,
    });
    expect(asset.statusCode, asset.body).toBe(200);
    expect(asset.rawPayload).toEqual(pngHeader);
  });

  it.each(["batch", "session"] as const)("rejects a %s multipart upload as soon as report and assets exceed 50 MiB total", async (kind) => {
    const { send, fields } = await uploadTarget(kind, "超限", "report.md", 6);
    const fullFile = imageAtLimit();
    const boundary = "over-limit-" + kind;
    const response = await send(boundary, multipartWithAssets(boundary, fields, {
      filename: "report.md",
      bytes: fullFile,
    }, [
      ...fiveImages(fullFile),
      { filename: "last.png", bytes: Buffer.from([0x61]) },
    ]));

    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({ code: "SUBMISSION_ASSET_TOTAL_TOO_LARGE" });
  });

  // The inject harness leaves the caller's Readable open. Count generated
  // chunks to verify early rejection. multipart-upload-budget tests teardown.
  it.each(["session", "batch item"] as const)("stops consuming a chunked %s request shortly after the attachment cap is crossed", async (target) => {
    const kind = target === "session" ? "session" : "batch";
    const { send, fields } = await uploadTarget(kind, "流式超限", reportName, 6);
    const boundary = "counted-stream-" + kind;
    let chunksProduced = 0;
    const payload = streamingOversizedMultipart(boundary, fields, (count) => { chunksProduced = count; });
    const response = await send(boundary, payload);

    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({ code: "SUBMISSION_ASSET_TOTAL_TOO_LARGE" });
    expect(chunksProduced).toBeLessThanOrEqual(820);
  });

  it.each([
    ["accepts the existing 10 MiB report plus 50 MiB attachment limit", "batch", 202],
    ["accepts the same 10 MiB report plus 50 MiB attachment limit for a single session", "session", 201],
  ] as const)("%s", async (_name, kind, status) => {
    const { send, fields } = await uploadTarget(kind, "兼容边界", reportName, 5);
    const report = Buffer.alloc(tenMiB, 0x20);
    const links = Array.from({ length: 5 }, (_, i) => `![${i}](assets/${i}.png)`);
    Buffer.from("# 报告\n\n" + links.join("\n")).copy(report);
    const boundary = "legacy-limits";
    const response = await send(boundary, multipartWithAssets(
      boundary, fields, { filename: reportName, bytes: report }, fiveImages(imageAtLimit()),
    ));

    expect(response.statusCode, response.body).toBe(status);
  });
});

const reportName = "20260001_张晓明_报告.md";
const tenMiB = 10 * 1024 * 1024;
const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function imageAtLimit() {
  const image = Buffer.alloc(tenMiB, 0x61);
  pngHeader.copy(image);
  return image;
}

function fiveImages(bytes: Buffer) {
  return Array.from({ length: 5 }, (_, index) => ({ filename: index + ".png", bytes }));
}

async function uploadTarget(kind: "batch" | "session", title: string, filename: string, count: number) {
  const { app, assignmentId } = await setup();
  const fields: Record<string, string> = {
    assetManifest: JSON.stringify(Array.from({ length: count }, (_, i) => "assets/" + i + ".png")),
  };
  let url = "/api/grading/sessions";
  if (kind === "batch") {
    const draft = await app.inject({
      method: "POST",
      url: "/api/grading/batch-uploads",
      payload: { title, assignmentId, rubricVersion: 1, concurrency: 1, items: [{ filename }] },
    });
    expect(draft.statusCode, draft.body).toBe(201);
    const { id, items } = draft.json();
    url = `/api/grading/batch-uploads/${id}/items/${items[0].id}/file`;
  } else {
    Object.assign(fields, {
      assignmentId, rubricVersion: "1", studentName: "张晓明", studentNumber: "20260001", submissionTitle: title,
    });
  }
  function send(boundary: string, payload: Buffer | Readable) {
    return app.inject({
      method: kind === "batch" ? "PUT" : "POST",
      url,
      headers: { "content-type": "multipart/form-data; boundary=" + boundary },
      payload,
    });
  }
  return { fields, send };
}

function streamingOversizedMultipart(
  boundary: string,
  fields: Record<string, string>,
  onAttachmentChunk: (count: number) => void,
): Readable {
  const chunkSize = 64 * 1024;
  const chunksPerAttachment = tenMiB / chunkSize;
  const attachmentChunk = Buffer.alloc(chunkSize, 0x61);
  pngHeader.copy(attachmentChunk);
  let attachmentChunks = 0;
  async function* body(): AsyncGenerator<Buffer> {
    for (const [name, value] of Object.entries(fields))
      yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="20260001_张晓明_报告.md"\r\nContent-Type: application/octet-stream\r\n\r\n# report\n\r\n`);
    for (let index = 0; index < 6; index += 1) {
      yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="asset"; filename="${index}.png"\r\nContent-Type: application/octet-stream\r\n\r\n`);
      for (let chunk = 0; chunk < chunksPerAttachment; chunk += 1) {
        attachmentChunks += 1;
        onAttachmentChunk(attachmentChunks);
        yield attachmentChunk;
      }
      yield Buffer.from("\r\n");
    }
    yield Buffer.from(`--${boundary}--\r\n`);
  }
  return Readable.from(body());
}
