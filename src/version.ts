import packageJson from "../package.json" with { type: "json" };

export const BRIDGE_VERSION: string = packageJson.version;
/** The major version: a change that breaks Aper raises both. */
export const BRIDGE_API_VERSION = Number(BRIDGE_VERSION.split(".")[0]);
