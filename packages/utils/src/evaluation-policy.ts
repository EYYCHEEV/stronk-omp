/** Unattested v19 routes must not consume a host-scoped evaluation or its inputs.
 * Remember the launch state: clearing a variable must not widen the session. */
const launchScoped = process.env.OMP_EVALUATION_POLICY !== undefined || process.env.OMP_EVALUATION_POLICY_SHA256 !== undefined;
export function denyEvaluationIngress(route: string): void {
	if (launchScoped || process.env.OMP_EVALUATION_POLICY !== undefined || process.env.OMP_EVALUATION_POLICY_SHA256 !== undefined) {
		throw new Error(`Evaluation policy: unsupported ${route}`);
	}
}
