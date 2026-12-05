// Renders the React client on the server, as a framework would before hydration.
import { renderToString } from "react-dom/server";
import { Board } from "./board.tsx";

console.log(renderToString(<Board endpoint="/v1/query/ndjson" />));
