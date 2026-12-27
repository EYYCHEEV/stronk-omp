import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HelpProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/help-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { BUILTIN_TOOLS, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

it("serves full usage from all twelve registered owners and the selected edit grammar", async () => {
	const tools = new Map<string, Tool>();
	const session = {
		cwd: process.cwd(), settings: Settings.isolated({ "edit.mode": "hashline" }), hasUI: true,
		getSessionSpawns: () => "*", getToolByName: (name: string) => tools.get(name),
	} as ToolSession;
	const handler = new HelpProtocolHandler();
	const read = async (url: string) => (await handler.resolve(parseInternalUrl(url), { session })).content;
	for (const name of ["ask", "bash", "edit", "eval", "glob", "grep", "read", "task", "todo", "wait", "web_search", "write"] as const) {
		const tool = await BUILTIN_TOOLS[name](session);
		if (!tool) throw new Error(`missing tool ${name}`);
		tools.set(name, tool);
		const topic = `help://${name}/usage`;
		expect(await read(`help://${name}`)).toContain(topic);
		expect(await read(topic)).toContain(tool.description);
	}
	expect(await read("help://edit/grammar")).toContain("*** Begin Patch");
	expect(await read("help://ask/usage")).toContain('<input type="radio"');
	expect(await read("help://eval/usage")).toContain("%load");
});
