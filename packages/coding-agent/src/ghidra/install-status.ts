/** Install progress is observable without loading the provisioner. */
export const installProgress: { status?: string } = {};

export function ghidraInstallStatus(): string | undefined {
	return installProgress.status;
}
