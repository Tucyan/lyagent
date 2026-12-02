import type { FastifyInstance, FastifyRequest } from "fastify";
import { AccountAdminService } from "../services/account-admin-service.js";
import { KnowledgeSyncError, KnowledgeSyncService, MAX_SYNC_BUNDLE_BYTES } from "../services/knowledge-sync-service.js";

const MAX_CONCURRENT_SYNC_UPLOADS = 2;

interface StudentSyncRouteDependencies {
  accounts: Pick<AccountAdminService, "verifySyncToken">;
  syncService: KnowledgeSyncService;
}

export function registerStudentSyncRoutes(
  app: FastifyInstance,
  deps: StudentSyncRouteDependencies,
): void {
  app.register(async (scope) => {
    registerScopedSyncRoutes(scope, deps);
  });
}

function registerScopedSyncRoutes(app: FastifyInstance, deps: StudentSyncRouteDependencies): void {
  const uploads = new Set<FastifyRequest>();
  const importing = new WeakSet<FastifyRequest>();
  const releaseUpload = async (request: FastifyRequest) => {
    if (!importing.has(request)) uploads.delete(request);
  };

  app.addContentTypeParser(["application/zip", "application/octet-stream"], { parseAs: "buffer", bodyLimit: MAX_SYNC_BUNDLE_BYTES }, (_req, body, done) => {
    done(null, body);
  });

  app.post<{ Params: { courseId: string } }>("/api/sync/courses/:courseId/releases", {
    bodyLimit: MAX_SYNC_BUNDLE_BYTES,
    async onRequest(request, reply) {
      const authHeader = request.headers.authorization;
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
      if (!deps.accounts.verifySyncToken(token)) {
        return reply.code(401).send({ code: "UNAUTHORIZED", message: "同步令牌无效或已撤销" });
      }
      if (uploads.size >= MAX_CONCURRENT_SYNC_UPLOADS) {
        return reply.code(429).send({ code: "SYNC_BUSY", message: "正在处理其他资料同步，请稍后重试" });
      }
      uploads.add(request);
    },
    onResponse: releaseUpload,
    onRequestAbort: releaseUpload,
    onTimeout: releaseUpload,
    errorHandler(error, _request, reply) {
      if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return reply.code(413).send({ code: "INVALID_BUNDLE", message: "资料包大小超出允许范围" });
      }
      if (error.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
        return reply.code(415).send({ code: "INVALID_BUNDLE", message: "请求体必须为 ZIP 二进制流" });
      }
      if (error.code === "FST_ERR_CTP_INVALID_CONTENT_LENGTH") {
        return reply.code(400).send({ code: "INVALID_BUNDLE", message: "请求体长度与声明不一致" });
      }
      throw error;
    },
  }, async (request, reply) => {

    const body = request.body;
    if (!Buffer.isBuffer(body)) {
      return reply.code(400).send({ code: "INVALID_BUNDLE", message: "请求体必须为 ZIP 二进制流" });
    }

    const expectedSha256 = typeof request.headers["x-bundle-sha256"] === "string"
      ? request.headers["x-bundle-sha256"]
      : undefined;

    importing.add(request);
    try {
      const result = await deps.syncService.importReleaseBundle({
        courseId: request.params.courseId,
        bundleBytes: body,
        ...(expectedSha256 ? { expectedSha256 } : {}),
      });
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof KnowledgeSyncError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message });
      }
      throw error;
    } finally {
      importing.delete(request);
      uploads.delete(request);
    }
  });
}
