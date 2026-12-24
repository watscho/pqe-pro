import { pqe } from "../../../../../lib/pqe.js";

export const POST = async (request) => (await pqe()).fetch(request);
