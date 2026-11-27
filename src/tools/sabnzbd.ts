import type { Ctx } from "../context.js";
import { READ_ONLY, ToolDef, TRIGGERS_ACTION, clampInt, formatBytes, jsonText, stringArg } from "../util.js";

export function sabnzbdTools(ctx: Ctx): ToolDef[] {
  const sab = ctx.sabnzbd;
  if (!sab) return [];
  return [
    {
      tool: {
        name: "sab_get_queue",
        description: "SABnzbd's active downloads: speed, progress and time left for each.",
        inputSchema: { type: "object", properties: { limit: { type: "number", description: "Default 25, max 100" } } },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const q = await sab.getQueue(0, clampInt(args.limit, 25, 1, 100));
        return jsonText({
          status: q.status, paused: q.paused, speed: q.speed, timeLeft: q.timeleft, mbLeft: q.mbleft,
          diskFreeGB: q.diskspace1, total: q.noofslots_total,
          items: q.slots.map((s) => ({ nzoId: s.nzo_id, name: s.filename, status: s.status, category: s.cat, progress: `${s.percentage}%`, sizeMB: s.mb, mbLeft: s.mbleft, timeLeft: s.timeleft })),
        });
      },
    },
    {
      tool: {
        name: "sab_get_history",
        description: "SABnzbd's finished downloads, including failures and why they failed.",
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "number", description: "Default 20, max 100" },
            search: { type: "string", description: "Filter by name" },
          },
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const h = await sab.getHistory(clampInt(args.limit, 20, 1, 100), stringArg(args, "search"));
        return jsonText({
          total: h.noofslots,
          items: h.slots.map((s) => ({
            nzoId: s.nzo_id, name: s.name, status: s.status, category: s.category, size: formatBytes(s.bytes),
            completed: s.completed ? new Date(s.completed * 1000).toISOString() : null, failMessage: s.fail_message || null,
          })),
        });
      },
    },
    {
      tool: {
        name: "sab_pause",
        description: "Pause all SABnzbd downloads.",
        inputSchema: { type: "object", properties: {} },
        annotations: TRIGGERS_ACTION,
      },
      async handler() {
        return jsonText({ success: await sab.pause(), paused: true });
      },
    },
    {
      tool: {
        name: "sab_resume",
        description: "Resume SABnzbd downloads.",
        inputSchema: { type: "object", properties: {} },
        annotations: TRIGGERS_ACTION,
      },
      async handler() {
        return jsonText({ success: await sab.resume(), paused: false });
      },
    },
  ];
}
