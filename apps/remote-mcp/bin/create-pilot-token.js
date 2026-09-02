#!/usr/bin/env node
// 초대 토큰은 여기서 한 번만 평문으로 출력한다. config에는 아래 tokenHash만 넣고,
// 평문은 비밀 관리 도구 또는 안전한 초대 채널을 통해 파일럿 담당자에게 전달한다.
import { createHash, randomBytes } from "node:crypto";

const token = `kst_pilot_${randomBytes(32).toString("base64url")}`;
const tokenHash = createHash("sha256").update(token).digest("hex");

process.stdout.write(`${JSON.stringify({ token, tokenHash }, null, 2)}\n`);
