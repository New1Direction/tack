import pkg from "../package.json" with { type: "json" };

/** Tack's version, from package.json; bundled into the compiled binary. */
export const VERSION: string = pkg.version;
