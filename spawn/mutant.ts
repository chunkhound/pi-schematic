/** Test-only mutation switch. Read at each call site so scenario runners may change it between runs. */
const SPAWN_MUTANT_ENV = "PI_SCHEMATIC_SPAWN_MUTANT";

export function isMutant(id: string): boolean {
	return process.env[SPAWN_MUTANT_ENV] === id;
}
