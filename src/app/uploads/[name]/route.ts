import { Readable } from "node:stream";
import { open } from "node:fs/promises";
import path from "node:path";
import { uploadDir } from "@/lib/uploads";

const TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
};

/** Serves admin-uploaded images from the upload folder. Names are generated on upload and never change. */
async function serve(head: boolean, ctx: RouteContext<"/uploads/[name]">) {
  const { name } = await ctx.params;
  const type = TYPES[name.split(".").pop()?.toLowerCase() ?? ""];
  if (typeof type !== "string" || name !== path.basename(name)) return new Response("Not found", { status: 404 });
  const file = await open(path.join(uploadDir(), name), "r").catch(() => null);
  if (!file) return new Response("Not found", { status: 404 });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) {
      await file.close();
      return new Response("Not found", { status: 404 });
    }
    const headers = {
      "Content-Type": type,
      "Content-Length": String(stat.size),
      "Cache-Control": "public, max-age=31536000, immutable",
    };
    if (head) {
      await file.close();
      return new Response(null, { headers });
    }
    // Bound the queue in chunks. The read stream owns the handle until EOF or cancellation.
    const body = Readable.toWeb(file.createReadStream(), {
      strategy: { highWaterMark: 2 },
    }) as ReadableStream<Uint8Array>;
    return new Response(body, { headers });
  } catch {
    await file.close();
    return new Response("Not found", { status: 404 });
  }
}

export function GET(_req: Request, ctx: RouteContext<"/uploads/[name]">) {
  return serve(false, ctx);
}

export function HEAD(_req: Request, ctx: RouteContext<"/uploads/[name]">) {
  return serve(true, ctx);
}
