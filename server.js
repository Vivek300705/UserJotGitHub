import { createServer } from "node:http";
import { createSync } from "./sync.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024;

const need = (name) => {
  if (!process.env[name]) throw new Error(`Set ${name}. See README.md.`);
  return process.env[name];
};

const handle = createSync({
  userjotToken: need("USERJOT_TOKEN"),
  userjotSecret: need("USERJOT_WEBHOOK_SECRET"),
  userjotActor: process.env.USERJOT_ACTOR,
  githubToken: need("GITHUB_TOKEN"),
  githubSecret: need("GITHUB_WEBHOOK_SECRET"),
  githubRepo: need("GITHUB_REPO"),
});

createServer(async (request, response) => {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return response.writeHead(413, { connection: "close" }).end("Too large");
      chunks.push(chunk);
    }
    const { status, text } = await handle(request.url.split("?")[0], request.headers, Buffer.concat(chunks));
    response.writeHead(status, { "content-type": "text/plain" }).end(text);
  } catch (error) {
    console.error(error);
    response.destroy();
  }
}).listen(process.env.PORT ?? 3000);
