/** The core's SDK namespaces that scripts call, in the order `search` lists them (docs/dev/server-sdk.md). */

import { DECISIONS } from "./decisions.js";
import { IMAGES } from "./images.js";
import { MODELS } from "./models.js";
import { NODES } from "./nodes.js";
import { NOTIFICATIONS } from "./notifications.js";
import { PROJECTS, TASKS } from "./projects.js";
import { REVIEWS } from "./reviews.js";
import { SESSIONS } from "./sessions.js";
import { TOOLS } from "./tools.js";
import { UI } from "./ui.js";
import type { ScriptNamespace } from "@reins/sdk/server";
import type { CallContext } from "./declaration.js";

export const CORE_NAMESPACES: readonly ScriptNamespace<CallContext>[] = [TASKS, SESSIONS, PROJECTS, UI, MODELS, REVIEWS, NODES, TOOLS, IMAGES, DECISIONS, NOTIFICATIONS];
