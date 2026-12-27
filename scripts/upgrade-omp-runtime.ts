/** Read-only candidate checks. Executed with the pinned Bun inside the build sandbox, never with a candidate script loader. */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = process.cwd();
interface Package { name: string; version: string; packageManager?: string; engines?: { bun?: string }; dependencies?: Record<string,string>; devDependencies?: Record<string,string> }
const pkg = (dir: string): Package => JSON.parse(readFileSync(join(dir,"package.json"),"utf8"));
const lock = Bun.JSONC.parse(readFileSync(join(root,"bun.lock"),"utf8")) as { packages: Record<string, [string,...unknown[]]> };
const visited = new Set<string>();
function check(dir: string, development = false) {
	const key = `${dir}:${development}`;
	if (visited.has(key)) return;
	visited.add(key);
	const p = pkg(dir);
	for (const range of [p.engines?.bun, p.packageManager?.match(/^bun@(.+)$/)?.[1]]) {
		if (range !== undefined && !Bun.semver.satisfies(Bun.version, range)) throw new Error("Bun engine mismatch");
	}
	for (const name of Object.keys({ ...p.dependencies, ...(development ? p.devDependencies : {}) })) {
		if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || name.split("/").some(s => s === "." || s === "..")) throw new Error("Invalid dependency name");
		let parent = dir;
		while (!existsSync(join(parent,"node_modules",name,"package.json"))) {
			if (parent === root) throw new Error(`Missing staged package: ${name}`);
			parent = dirname(parent);
		}
		const location = join(parent,"node_modules",name), target = realpathSync(location);
		if (!target.startsWith(root+"/")) throw new Error("Dependency escaped candidate");
		const rel = relative(root,location);
		const lockKey = rel.startsWith("node_modules/") ? rel.slice(13).split("/node_modules/").join("/") : `${pkg(parent).name}/${name}`;
		const pin = lock.packages[lockKey]?.[0];
		const dep = pkg(target);
		if (pin !== `${dep.name}@${dep.version}` && pin !== `${dep.name}@workspace:${relative(root,target)}`) throw new Error(`Staged package does not match lock: ${name}`);
		check(target);
	}
}
if (!pkg(root).packageManager?.startsWith("bun@")) throw new Error("Missing Bun package manager declaration");
for (const sub of ["", "packages/coding-agent", "packages/natives", "packages/utils", "packages/stats", "packages/collab-web"]) check(resolve(root,sub), true);
