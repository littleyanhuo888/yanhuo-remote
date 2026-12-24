import pkg from "../../../package.json";

export const YANHUO_PACKAGE_NAME = typeof pkg.name === "string" ? pkg.name : "yanhuo-coder";
export const YANHUO_VERSION = typeof pkg.version === "string" ? pkg.version : "0.2.0";
