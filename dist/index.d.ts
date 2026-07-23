import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-runtime";
declare const plugin: {
    id: string;
    name: string;
    description: string;
    register(api: OpenClawPluginApi): void;
};
export default plugin;
