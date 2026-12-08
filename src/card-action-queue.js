const crypto = require("crypto");

const CARD_ACTIONS = new Set([
  "accept", "reject", "update_progress", "extend", "complete", "reporter_confirm", "reporter_reopen"
]);
const HOST = "eb.tencentcloudapi.com";
const CONTENT_TYPE = "application/json; charset=utf-8";
const EVENT_SOURCE = "feishu-ticket-api-v2";
const EVENT_TYPE = "feishu:ticket:card-action";

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function signPutEvents(body, credentials, region, now = Date.now()) {
  const timestamp = Math.floor(now / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const scope = `${date}/eb/tc3_request`;
  const signedHeaders = "content-type;host;x-tc-action";
  const canonicalHeaders = `content-type:${CONTENT_TYPE}\nhost:${HOST}\nx-tc-action:putevents\n`;
  const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, sha256(body)].join("\n");
  const toSign = ["TC3-HMAC-SHA256", timestamp, scope, sha256(canonicalRequest)].join("\n");
  const hmac = (key, value) => crypto.createHmac("sha256", key).update(value).digest();
  const dateKey = hmac(`TC3${credentials.secretKey}`, date);
  const signingKey = hmac(hmac(dateKey, "eb"), "tc3_request");
  const signature = hmac(signingKey, toSign).toString("hex");
  return {
    "Content-Type": CONTENT_TYPE,
    "X-TC-Action": "PutEvents",
    "X-TC-Version": "2021-04-16",
    "X-TC-Region": region,
    "X-TC-Timestamp": String(timestamp),
    "X-TC-Token": credentials.sessionToken,
    Authorization: `TC3-HMAC-SHA256 Credential=${credentials.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
}

function roleCredentials(headers, env = process.env) {
  // SCF overwrites these reserved headers with the current request's role credentials.
  if (env.TENCENTCLOUD_RUNENV === "SCF" && headers["x-scf-session-token"] &&
      headers["x-scf-secret-id"] && headers["x-scf-secret-key"]) {
    return {
      secretId: headers["x-scf-secret-id"],
      secretKey: headers["x-scf-secret-key"],
      sessionToken: headers["x-scf-session-token"]
    };
  }
  return {
    secretId: env.TENCENTCLOUD_SECRETID,
    secretKey: env.TENCENTCLOUD_SECRETKEY,
    sessionToken: env.TENCENTCLOUD_SESSIONTOKEN
  };
}

function validActionJob(job) {
  return Boolean(job && typeof job.id === "string" && /^[0-9a-f]{64}$/.test(job.id) &&
    CARD_ACTIONS.has(job.action) && typeof job.recordId === "string" && /^rec[\w-]{1,125}$/.test(job.recordId) &&
    typeof job.actor?.open_id === "string" && /^ou_[\w-]{1,125}$/.test(job.actor.open_id) &&
    typeof job.actor.name === "string" &&
    Number.isSafeInteger(job.requestedAt) && job.requestedAt > 0 && job.requestedAt <= 8640000000000000 &&
    Number.isSafeInteger(job.input?.version) && job.input.version >= 0 &&
    ["promisedAt", "progress", "resolution", "reason"].every((name) => typeof job.input[name] === "string"));
}

function actionJob(parsed, actor, eventId, createdAt, receivedAt = Date.now()) {
  const { name: action, recordId } = parsed;
  const version = parsed.input.version;
  const input = { ...parsed.input, version: /^\d+$/.test(String(version)) ? Number(version) : -1 };
  const eventTime = Number(createdAt);
  const job = {
    id: sha256(eventId ? JSON.stringify(["event", eventId]) : JSON.stringify([recordId, action, actor.open_id, input])),
    action,
    recordId,
    actor,
    input,
    requestedAt: Number.isSafeInteger(eventTime) && Math.abs(receivedAt - eventTime) < 300000 ? eventTime : receivedAt
  };
  return validActionJob(job) ? job : null;
}

function queueError(code) {
  return Object.assign(new Error(code), { code });
}

function eventKey(token) {
  if (!token) throw queueError("QUEUE_TOKEN_UNAVAILABLE");
  return crypto.createHash("sha256").update("feishu-card-action-event:").update(token).digest();
}

function sealActionEvent(job, token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", eventKey(token), iv);
  const payload = Buffer.concat([cipher.update(JSON.stringify(job), "utf8"), cipher.final()]);
  return { sealed: Buffer.concat([iv, cipher.getAuthTag(), payload]).toString("base64url") };
}

function openActionEvent(data, token) {
  const parsed = typeof data === "string" ? JSON.parse(data) : data;
  if (typeof parsed?.sealed !== "string") throw new Error("Invalid card action event envelope");
  const payload = Buffer.from(parsed.sealed, "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", eventKey(token), payload.subarray(0, 12));
  decipher.setAuthTag(payload.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString("utf8"));
}

function validProbeId(value) {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

function createActionQueue({ eventBusId, region, token }, request = fetch) {
  return async (job, { headers, deadlineAt }) => {
    const credentials = roleCredentials(headers);
    if (!credentials.secretId || !credentials.secretKey || !credentials.sessionToken) {
      throw queueError("QUEUE_ROLE_UNAVAILABLE");
    }
    const dataJson = JSON.stringify(sealActionEvent(job, token));
    if (Buffer.byteLength(dataJson) > 64 * 1024) throw queueError("QUEUE_PAYLOAD_TOO_LARGE");
    const body = JSON.stringify({
      EventBusId: eventBusId,
      EventList: [{ Source: EVENT_SOURCE, Type: EVENT_TYPE, Subject: EVENT_SOURCE, Data: dataJson }]
    });
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) throw queueError("QUEUE_DEADLINE_EXCEEDED");
    const response = await request(`https://${HOST}/`, {
      method: "POST", body, headers: signPutEvents(body, credentials, region),
      signal: AbortSignal.timeout(remainingMs), redirect: "error"
    });
    const data = (await response.json())?.Response;
    if (!response.ok || data?.Error || typeof data?.RequestId !== "string" || !data.RequestId) {
      if (typeof data?.Error?.Code === "string" && /^[\w.]{1,100}$/.test(data.Error.Code)) throw queueError(data.Error.Code);
      throw queueError("QUEUE_NOT_CONFIRMED");
    }
    return data.RequestId;
  };
}

module.exports = {
  CARD_ACTIONS, EVENT_SOURCE, EVENT_TYPE, actionJob, validActionJob, validProbeId,
  sealActionEvent, openActionEvent, createActionQueue
};
