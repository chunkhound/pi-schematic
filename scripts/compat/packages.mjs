/**
 * Vocabulary: the Pi package family.
 *
 * The two sets stay distinct. The host lane installs the peer set and lets the host supply
 * it; the current lane also synchronizes pi-agent-core, which the coding agent pulls in
 * transitively. Every occurrence of a synchronized package must report one version.
 */

/** The Pi coding agent package whose release the lane follows. */
export const PI_CODING_AGENT = "@earendil-works/pi-coding-agent";

/** The three direct Pi peers the extension declares. */
export const PI_PEER_PACKAGES = ["@earendil-works/pi-ai", PI_CODING_AGENT, "@earendil-works/pi-tui"];

/** The transitive Pi package the coding agent installs. */
export const PI_AGENT_CORE = "@earendil-works/pi-agent-core";

/** The package names whose installed versions must be synchronized. */
export const PI_SYNC_PACKAGES = [PI_AGENT_CORE, ...PI_PEER_PACKAGES];

/** The schema package whose version must match the Pi release. */
export const TYPEBOX = "typebox";
