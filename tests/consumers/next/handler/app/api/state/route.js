import { seen } from "../../../lib/pqe.js";

export const dynamic = "force-dynamic";
export const GET = () => Response.json(seen);
