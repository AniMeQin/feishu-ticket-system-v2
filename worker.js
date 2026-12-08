const { EVENT_SOURCE, EVENT_TYPE, validActionJob, validProbeId, openActionEvent } = require("./src/card-action-queue");

function createWorker({ baseUrl, token }, request = fetch) {
  return async (event) => {
    if (!baseUrl || !token) throw new Error("Missing card action worker configuration");
    const envelope = typeof event === "string" ? JSON.parse(event) : event;
    const fromEventBus = envelope?.type === EVENT_TYPE && envelope.source === EVENT_SOURCE;
    const job = fromEventBus ? openActionEvent(envelope.data, token) : envelope;
    const probe = validProbeId(job?.probeId);
    if (!probe && (!fromEventBus || !validActionJob(job))) throw new Error("Invalid card action event");
    const url = new URL("/jobs/card-action", baseUrl);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid card action worker URL");

    const response = await request(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(probe ? { probeId: job.probeId, publish: !fromEventBus } : job),
      redirect: "error",
      signal: AbortSignal.timeout(105000)
    });
    const result = await response.json();
    if (!response.ok || result?.code !== 0) {
      throw new Error(`Card action execution failed (${response.status})`);
    }
    return { id: probe ? job.probeId : job.id, outcome: result.data?.outcome };
  };
}

exports.createWorker = createWorker;
exports.main_handler = createWorker({
  baseUrl: process.env.CARD_ACTION_SERVICE_URL,
  token: process.env.CARD_ACTION_WORKER_TOKEN
});
