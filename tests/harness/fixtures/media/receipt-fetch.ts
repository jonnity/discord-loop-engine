// 成功ケースだけ明示 import する。未知URLは常に拒否する。
import { copyFile, readdir, readFile } from "node:fs/promises";
import path from "node:path";
globalThis.fetch = async (input, init) => {
 if(String(input)!=="https://cdn.discordapp.com/attachments/456/111/demo.mp4?signature=secret")throw Error("fixture: unknown fetch");
 if(init?.headers)throw Error("fixture: credentials to CDN");
 if(process.env.RECEIPT_FAIL)throw Error("fixture: download failed");
 const bytes = await readFile(process.env.SENT_COPY!);
 if (process.env.RECEIPT_BODY_MISMATCH) bytes[bytes.length - 1] ^= 1;
 const capture = process.env.RECEIPT_CAPTURE;
 if (!capture) return new Response(bytes);
 let sent = false;
 const stream = new ReadableStream({
  async pull(controller) {
   if (!sent) {
    sent = true;
    controller.enqueue(bytes);
    return;
   }
   const tmp = process.env.TMPDIR!;
   const dirs = await readdir(tmp, { withFileTypes: true });
   const owned = dirs.filter((entry) => entry.isDirectory());
   if (owned.length !== 1) throw Error("fixture: missing or ambiguous download directory");
   await copyFile(path.join(tmp, owned[0].name, "download.mp4"), capture);
   controller.close();
  },
 }, { highWaterMark: 0 });
 return new Response(stream, { headers: { "content-length": String(bytes.length) } });
};
