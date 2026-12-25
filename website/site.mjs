/* global document, window, location */
const $ = (selector) => document.querySelector(selector);
const escape = (value) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy]");
  if (!button || button.disabled) {
    return;
  }
  const original = button.innerHTML;
  button.disabled = true;
  try {
    await navigator.clipboard.writeText(
      button.dataset.copy || button.nextElementSibling.textContent,
    );
    button.textContent = "Copied!";
  } catch {
    button.textContent = button.dataset.copy || "Select to copy";
    const range = document.createRange();
    range.selectNodeContents(button.nextElementSibling || button);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  }
  window.setTimeout(() => {
    button.innerHTML = original;
    button.disabled = false;
  }, 1500);
});
if ($("#replay")) {
  $("#replay").onclick = async function () {
    this.disabled = true;
    const rows = [...document.querySelectorAll("li")];
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      await Promise.all(
        rows.map(
          (row, i) =>
            row.animate(
              [
                { opacity: 0, transform: "translateY(6px)" },
                { opacity: 1, transform: "none" },
              ],
              { delay: 200 + 650 * i, duration: 280, fill: "backwards" },
            ).finished,
        ),
      );
    }
    this.disabled = false;
  };
} else {
  const { entries, guides, board, meanings, risks, failures, examples, routes } = JSON.parse(
    $("#data").textContent,
  );
  const slug = (title) =>
    title
      .toLowerCase()
      .replaceAll(".", "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-$/, "");
  const current = () => location.hash.slice(1).split("~")[0] || "quick-start";
  const link = (id, label) =>
    '<a href="#' +
    id +
    '" ' +
    (current() === id ? 'aria-current="page"' : "") +
    ">" +
    escape(label) +
    "</a>";
  const typeLinks = new Map();
  for (const entry of entries) {
    for (const item of entry.items) {
      if (!typeLinks.has(item.name) || entry.name === "core") {
        typeLinks.set(item.name, "api/" + entry.name + "/" + item.name);
      }
    }
  }
  const keywords = new Set(
    "async await as const let import export from function return class new throw try catch finally if else typeof type interface declare readonly extends implements string number boolean void unknown true false null undefined of for in get this satisfies yield default".split(
      " ",
    ),
  );
  // Tokenize before escaping. Markup, comments and string contents are always text.
  function highlight(source, lang, links) {
    if (lang === "sh") {
      const script = source.match(/^([\s\S]*?<<'JS'\n)([\s\S]+)\nJS$/);
      if (script) {
        return highlight(script[1], "sh", false) + highlight(script[2], "js", false) + "\nJS";
      }
    }
    const ts =
      /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|[a-zA-Z_$][\w$]*|[^]/g;
    const shell = /#.*|"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+|[^]/g;
    let html = "";
    for (const match of source.matchAll(lang === "sh" ? shell : ts)) {
      const word = match[0];
      const safe = escape(word);
      let color;
      if (
        word.startsWith("//") ||
        word.startsWith("/*") ||
        (lang === "sh" && word.startsWith("#"))
      ) {
        color = "comment";
      } else if (/^["'`]/.test(word)) {
        color = "string";
      } else if (/^\d/.test(word)) {
        color = "number";
      } else if (
        lang === "sh" ? /^(npm|cd|git|openssl|curl|node|--?.+)/.test(word) : keywords.has(word)
      ) {
        color = "keyword";
      } else if (links && typeLinks.has(word) && typeLinks.get(word) !== current()) {
        html += link(typeLinks.get(word), word);
        continue;
      } else if (/^[A-Z]/.test(word)) {
        color = "type";
      } else if (/^\w/.test(word) && source[match.index + word.length] === "(") {
        color = "call";
      }
      html += color ? '<span class="tok-' + color + '">' + safe + "</span>" : safe;
    }
    return html;
  }
  const block = (code, lang = "ts", links = false) =>
    '<div class="snippet"><small>' +
    escape(lang.toUpperCase()) +
    "</small><button data-copy>Copy</button><pre>" +
    highlight(code.trim(), lang, links) +
    "</pre></div>";
  // Guides link to a section by its title alone; the address on the site names its guide too.
  const address = (id) => {
    const owner = guides.find((g) => slug(g.title) === id)
      ? undefined
      : guides.find((g) =>
          [...g.body.replace(fence, "").matchAll(/^#{2,3} (.+)$/gm)].some((m) => slug(m[1]) === id),
        );
    return owner ? slug(owner.title) + "~" + id : id;
  };
  const inline = (text) =>
    escape(text)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https:\/\/[^)]+)\)/g, '<a href="$2">$1</a>')
      .replace(
        /\[([^\]]+)\]\(#([^)]+)\)/g,
        (_, label, id) => '<a href="#' + address(id) + '">' + label + "</a>",
      );
  const cells = (row) =>
    row
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
  function paragraph(text) {
    if (text.startsWith("- ")) {
      const items = text.slice(2).split(/\n- /);
      return "<ul>" + items.map((item) => "<li>" + inline(item) + "</li>").join("") + "</ul>";
    }
    if (text.startsWith("|")) {
      const [head, , ...rows] = text.split("\n").map(cells);
      const row = (values, tag) =>
        "<tr>" + values.map((v) => `<${tag}>${inline(v)}</${tag}>`).join("") + "</tr>";
      return (
        '<div class="data-table"><table><thead>' +
        row(head, "th") +
        "</thead><tbody>" +
        rows.map((values) => row(values, "td")).join("") +
        "</tbody></table></div>"
      );
    }
    return "<p>" + inline(text) + "</p>";
  }
  const prose = (part) => part.trim().split(/\n\n+/).filter(Boolean).map(paragraph).join("");
  const fence = /^```(\w+)\n([\s\S]*?)^```[ \t]*$/gm;
  function markdown(body) {
    return body
      .split(fence)
      .map((part, i, all) => {
        if (i % 3 === 1) {
          return "";
        }
        if (i % 3 === 2) {
          return block(part, all[i - 1]);
        }
        return part
          .split(/^(##|###) (.+)$/m)
          .map((text, index, pieces) => {
            if (index % 3 === 1) {
              return "";
            }
            if (index % 3 === 0) {
              return prose(text);
            }
            const tag = "h" + pieces[index - 1].length;
            return `<${tag}>${inline(text)}</${tag}>`;
          })
          .join("");
      })
      .join("");
  }
  const theme = $("#theme");
  function paint(dark) {
    document.body.classList.toggle("dark", dark);
    theme.textContent = dark ? "☀  Light theme" : "☾  Dark theme";
  }
  try {
    paint(
      (window.localStorage.getItem("pqe-theme") ??
        (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark",
    );
  } catch {
    paint(false);
  }
  theme.onclick = () => {
    paint(!document.body.classList.contains("dark"));
    try {
      window.localStorage.setItem(
        "pqe-theme",
        document.body.classList.contains("dark") ? "dark" : "light",
      );
    } catch {
      // The theme still works when local storage is unavailable.
    }
  };

  const quick = {
    title: "Quick start",
    body: `New here? Read [Architecture](#architecture) or follow [PostgreSQL to React](#postgresql-to-react). For a local first request, start below.

## Run Board

Run the Board example locally to see a complete request without a database. The smoke test starts a temporary HTTPS service, queries it from Node, renders React on the server and checks shutdown.

\`\`\`sh
git clone --branch v{{version}} --depth 1 https://github.com/watscho/pqe-pro.git
cd pqe-pro/examples/board
\`\`\`

${board}

## Read the response

Expect one \`initial\` with board items, one \`patch\` for activity and one \`complete\`. Check the completion outcome before treating the page as successful. A stream that ends early is interrupted. Keep unavailable counts distinct from zero.

## Use your own data

Start with [createPqe](#less-wiring-with-createpqe), which Board uses, or wire [the engine yourself](#a-query). Replace the contract schemas, register a source and call it from your loaders. Keep the example's fixed identity on loopback. Authenticate real callers on the server and authorize each query. Then connect [a React client](#a-react-client) or use [the browser store](#api/browser).

Use ESM and keep all @pqe-pro packages on the same version. Check framework peer requirements in the [API reference](#api).`,
  };
  guides.unshift(quick);
  const menu = $("#menu");
  const search = $("#search");
  const article = $("#article");
  const compact = window.matchMedia("(max-width: 800px)");
  function nav() {
    const term = search.value
      .trim()
      .toLowerCase()
      .replace(/^@pqe-pro\//, "");
    menu.open = Boolean(term) || !compact.matches;
    const hits = guides
      .filter((g) => g.title.toLowerCase().includes(term) || g.body.toLowerCase().includes(term))
      .map((g) => link(slug(g.title), g.title));
    const api = [];
    for (const e of entries) {
      if (e.name.includes(term)) {
        api.push(link("api/" + e.name, e.name));
      }
      if (term) {
        for (const item of e.items) {
          for (const method of item.calls) {
            if (
              method.name !== item.name &&
              method.name !== "constructor" &&
              (item.name + "." + method.name).toLowerCase().includes(term) &&
              !item.name.toLowerCase().includes(term)
            ) {
              api.push(
                link(
                  "api/" + e.name + "/" + item.name + "~" + slug(method.name),
                  item.name + "." + method.name + " · " + e.name,
                ),
              );
            }
          }
          if (item.name.toLowerCase().includes(term) || item.summary.toLowerCase().includes(term)) {
            api.push(link("api/" + e.name + "/" + item.name, item.name + " · " + e.name));
          }
        }
      }
    }
    $("#links").innerHTML =
      hits.length + api.length
        ? (hits.length ? "<small>GUIDES</small>" + hits.join("") : "") +
          (api.length ? "<small>" + link("api", "API REFERENCE") + "</small>" + api.join("") : "")
        : "<p>No results. Try a package or symbol name.</p>";
  }
  function typeText(type) {
    const normalized = type.replace(/import\("\.[^"]+"\)\./g, "");
    const html = '<span class="signature">' + highlight(normalized, "ts", true) + "</span>";
    return normalized.length > 240
      ? "<details><summary>Expand type</summary>" + html + "</details>"
      : html;
  }
  function table(fields, owner) {
    if (!fields.length) {
      return "";
    }
    return (
      '<div class="field-table"><table><thead><tr><th>Name</th><th>Type and purpose</th></tr></thead><tbody>' +
      fields
        .map((p) => {
          let description = p.doc || meanings[p.name] || "";
          if (
            p.name === "groups" &&
            [
              "QueryDefinition",
              "QueryOptions",
              "PublicContract",
              "ContractOptions",
              "defineContract",
            ].includes(owner)
          ) {
            description = ["QueryDefinition", "QueryOptions"].includes(owner)
              ? "One loader for each declared group."
              : meanings.groupsSchema;
          }
          if (
            p.name === "input" &&
            ["PublicContract", "ContractOptions", "defineContract"].includes(owner)
          ) {
            description = "Validator for the request input.";
          }
          if (p.name === "key" && owner === "RedisLookup") {
            description = "Server-registered key segment under the tenant namespace.";
          }
          if (p.name === "token" && owner === "HttpSourceConfig") {
            description = "Private service credential for the fixed upstream.";
          }
          if (p.name === "transport" && owner === "TerminalRecord") {
            description = "Whether HTTP delivery finished or was interrupted.";
          }
          if (p.name === "identity" && /TaskContext/.test(owner)) {
            description = "Verified claims passed to the task.";
          }
          if (p.name === "endpoint" && owner === "DockerRuntimeTarget") {
            description = "Trusted local Docker Unix socket URL.";
          }
          if (p.name === "generation" && owner === "PostgresSourceConfig") {
            description = "UUID of the generation owning the source.";
          }
          if (p.name === "identity" && owner === "EngineOptions") {
            description = "Server-side identity resolver.";
          }
          if (p.name === "generation" && /Store|Client/.test(owner)) {
            description = "Monotonic client run number.";
          }
          if (p.name === "context" && owner === "VerifiedIdentity") {
            description = "Schema-validated claims for the selected query.";
          }
          return (
            '<tr><th scope="row">' +
            escape(p.name) +
            "<span>" +
            (p.optional ? "Optional" : "Required") +
            "</span>" +
            (p.initial ? "<span>Default · " + escape(p.initial) + "</span>" : "") +
            "</th><td>" +
            typeText(p.type) +
            (description ? "<div>" + escape(description) + "</div>" : "") +
            "</td></tr>"
          );
        })
        .join("") +
      "</tbody></table></div>"
    );
  }
  function minimal(item, entry) {
    const name = item.name;
    if (name === "PqeProvider" && entry.name === "vue") {
      return "h(PqeProvider, { client }, { default: () => h(Board) });";
    }
    if (examples[name]) {
      return examples[name];
    }
    if (name.endsWith("Schema")) {
      return (
        "const result = " +
        name +
        '.safeParse(raw);\nif (!result.success) throw new Error("Invalid input");\nconst validated = result.data;'
      );
    }
    if (name.endsWith("Digest")) {
      return "if (installed.digest !== " + name + ') throw new Error("Digest mismatch");';
    }
    if (name.endsWith("Version")) {
      return "const installed = manifest.find(step => step.version === " + name + ");";
    }
    if (name.endsWith("Definitions")) {
      return "const signatures = " + name + ".map(fn => fn.signature);";
    }
    if (name.endsWith("Sql")) {
      return "const bytes = Buffer.byteLength(" + name + ', "utf8");';
    }
    if (name.endsWith("Names")) {
      return "const supported = new Set(" + name + ");";
    }
    if (name === "registeredSessionBorrowV1Query") {
      return "const { name, text } = registeredSessionBorrowV1Query;";
    }
    if (name === "openTelemetryInstruments") {
      return "const instruments = Object.keys(openTelemetryInstruments);";
    }
    if (name === "referenceLimits") {
      return "const limits = referenceLimits;\nconst maximumRows = limits.maxPageSize;";
    }
    if (name === "referenceEngineLimits") {
      return "const memoryBudget = referenceEngineLimits.memoryBytes;";
    }
    if (name === "referencePolicy") {
      return "const deadlineMs = referencePolicy.requiredDeadlineMs;";
    }
    if (name === "publicValueStructure") {
      return "const maxDepth = publicValueStructure.maxDepth;";
    }
    return "";
  }
  function methodExample(owner, method) {
    const receiver =
      {
        QueryStore: "store",
        GenericQueryEngine: "engine",
        QueryServer: "server",
        ProgressiveReducer: "reducer",
        BoundedTelemetry: "telemetry",
        TaskContext: "context",
        ExecutionHandle: "handle",
      }[owner] ?? owner[0].toLowerCase() + owner.slice(1);
    const args = method.params.filter((p) => !p.optional).map((p) => p.name);
    const call =
      receiver + "." + method.name + (method.optional ? "?." : "") + "(" + args.join(", ") + ");";
    return (method.result.startsWith("Promise<") ? "await " : "") + call;
  }
  function reference(entry, item) {
    const name = item.name;
    const pkg = "@pqe-pro/" + entry.name;
    const methods = item.calls.filter((c) => c.name !== name && c.name !== "constructor");
    const main = item.calls.find((c) => !methods.includes(c));
    const [failure, caution] =
      risks[entry.name] ?? risks[entry.name.split("/")[0]] ?? risks.framework;
    let html =
      link("api/" + entry.name, pkg) +
      prose(item.summary) +
      "<h2>Import</h2>" +
      block("import " + (item.type ? "type " : "") + "{ " + name + ' } from "' + pkg + '";');
    const signature = block(item.code, "ts", true);
    html +=
      "<h2>Signature</h2>" +
      (item.code.length > 950
        ? "<details><summary>Full TypeScript declaration</summary>" + signature + "</details>"
        : signature);
    const parameters = (c) =>
      table(c.params, name) +
      c.params
        .filter((p) => p.fields.length)
        .map((p) => "<h3>" + escape(p.name) + " fields</h3>" + table(p.fields, name))
        .join("");
    if (main) {
      html +=
        "<h2>" +
        (main.name === "constructor" ? "Constructor" : "Parameters") +
        "</h2>" +
        (parameters(main) || "<p>No arguments.</p>") +
        "<h2>Returns</h2>" +
        typeText(main.result);
      const returned = entries
        .flatMap((e) => e.items)
        .find(
          (o) =>
            o.name !== name && main.result.replace(/^Promise</, "").split(/[<>]/)[0] === o.name,
        );
      if (returned) {
        html += prose(returned.summary);
      }
    }
    if (item.properties.length) {
      html += "<h2>Properties</h2>" + table(item.properties, name);
    }
    if (item.choices.length) {
      html +=
        "<h2>Allowed values</h2>" +
        item.choices.map((value) => "<code>" + escape(value) + "</code>").join(" ");
    }
    if (item.variants.length) {
      html +=
        "<h2>Variants</h2>" +
        item.variants
          .map((fields, index) => {
            const tag = fields.find((p) =>
              ["capacityScope", "status", "mode", "type", "command"].includes(p.name),
            );
            return (
              "<h3>" +
              (tag ? escape(tag.type) : "Variant " + (index + 1)) +
              "</h3>" +
              table(fields, name)
            );
          })
          .join("");
    }
    const sample = minimal(item, entry);
    const route =
      {
        parseNdjson: "http-and-ndjson",
        PublicProblemCode: "http-and-ndjson",
        validateEnrichment: "http-and-ndjson",
        openTelemetryTracing: "traces-with-opentelemetry",
        MemoryPlanInput: "planning-memory",
        QueryMemoryPlan: "planning-memory",
        executeSsr: "recipes",
        ClientRejection: "http-and-ndjson",
        QueryServerOptions: "http-terminal-observations",
        QueryServer: "a-query",
        ...Object.fromEntries(
          [
            "SourceHost",
            "SourceProfile",
            "RestSource",
            "RestSourceOptions",
            "RestCall",
            "GraphqlSource",
            "GraphqlSourceOptions",
            "GraphqlCall",
            "GraphqlError",
            "graphqlPartial",
            "graphqlErrorAt",
            "HttpSourceOptions",
            "PostgresSourceOptions",
          ].map((item) => [item, "sources"]),
        ),
        ...Object.fromEntries(
          [
            "createPqe",
            "processAuthority",
            "queryModes",
            "QueryMode",
            "QueryModeDefinition",
            "QueryExplanation",
            "ContractOptions",
            "QueryOptions",
            "Pqe",
            "PqeOptions",
            "PqeAddress",
            "PqeExplanation",
            "RequestIdentity",
            "ErrorReport",
            "ErrorObserver",
            "OwnedSource",
            "DrainOptions",
            "DrainRecord",
          ].map((item) => [item, "less-wiring-with-createpqe"]),
        ),
      }[name] ?? routes[entry.name];
    const guide = guides.find((g) => slug(g.title) === route);
    const references = guides.filter((g) => g.body.split(/\W+/).includes(name));
    const matches = [...new Set([guide, ...references])].flatMap((g) =>
      [...g.body.matchAll(fence)]
        .filter((m) => m[2].split(/\W+/).includes(name) && m[2].includes(pkg))
        .map((m) => ({ g, m })),
    );
    html += "<h2>Examples</h2>";
    if (sample) {
      html +=
        "<p>Usage inside your host application</p>" +
        block(sample, /^</.test(sample) ? "tsx" : "ts", true);
    }
    if (matches.length) {
      const { g, m } = matches[0];
      html +=
        '<details class="example"><summary>In context · ' +
        escape(g.title) +
        "</summary>" +
        block(m[2], m[1], true) +
        "</details>";
    }
    html += "<p>Walkthrough · " + link(route, guide.title) + "</p>";
    const adapter = entry.name.match(/^source-(postgres|mysql|redis)$/)?.[1];
    const topic =
      adapter || entry.name === "core"
        ? "Read from three real databases"
        : entry.name === "coordination"
          ? "Check physical capacity"
          : entry.name === "core/telemetry"
            ? "Check metrics"
            : entry.name === "core/protocol"
              ? "Read a complete and a broken stream"
              : "Run an HTTPS server, client and React render";
    const runnable = guides
      .find((g) => g.title === "Runnable examples")
      .body.split("## " + topic + "\n")[1]
      .split("\n## ")[0];
    html +=
      '<details class="run-example"><summary>Copy and run · ' +
      topic +
      "</summary>" +
      markdown(
        adapter
          ? runnable.replace(
              "node examples/databases/run.mjs\n",
              "node examples/databases/run.mjs " + adapter + "\n",
            )
          : runnable,
      ) +
      link("runnable-examples", "All runnable examples") +
      "</details>";
    if (methods.length) {
      html +=
        "<h2>Methods</h2>" +
        methods
          .map(
            (c) =>
              '<section class="method"><h3>' +
              escape(c.name) +
              "</h3>" +
              prose((c.optional ? "Optional. " : "") + c.doc) +
              block(methodExample(name, c), "ts", true) +
              parameters(c) +
              "<p><strong>Returns</strong> " +
              typeText(c.result) +
              "</p><h4>Errors and recovery</h4>" +
              prose(c.errors) +
              "</section>",
          )
          .join("");
    }
    html +=
      "<h2>Errors</h2>" +
      prose(main?.errors ?? failures[name] ?? failure) +
      "<h2>Caveats</h2>" +
      prose(caution);
    const related = new Set(item.code.split(/\W+/).filter((w) => w !== name && typeLinks.has(w)));
    for (const other of entry.items) {
      if (other.name !== name && other.code.split(/\W+/).includes(name)) {
        related.add(other.name);
      }
    }
    html +=
      "<h2>Related API</h2>" +
      [...related]
        .map((n) => link(typeLinks.get(n), n))
        .concat(link("api/" + entry.name, pkg))
        .join(" · ");
    html +=
      '<p><a href="https://github.com/watscho/pqe-pro/blob/main/' +
      item.source +
      '">View source ↗</a></p>';
    if (references.length) {
      html +=
        "<h2>In the guides</h2>" +
        references.map((g) => "<p>" + link(slug(g.title), g.title) + "</p>").join("");
    }
    return html;
  }
  function outline(id) {
    const guide = guides.some((g) => slug(g.title) === id);
    const headings = [...article.querySelectorAll(guide ? "h2,h3" : "h2,.method h3")];
    const target = location.hash.split("~")[1];
    let section;
    const items = headings.map((h) => {
      const key = slug(h.textContent);
      if (key === target) {
        section = h;
      }
      return (
        '<a class="' +
        h.localName +
        '" href="#' +
        escape(id) +
        "~" +
        key +
        '">' +
        escape(h.textContent) +
        "</a>"
      );
    });
    $("#outline").innerHTML = items.length ? "<small>ON THIS PAGE</small>" + items.join("") : "";
    if (section) {
      section.scrollIntoView();
    } else {
      window.scrollTo(0, 0);
    }
  }
  function render() {
    const id = current();
    // An address that names only a section, as in the README on npm.
    if (address(id) !== id) {
      location.replace("#" + address(id));
      return;
    }
    const guide = guides.find((g) => slug(g.title) === id);
    const entry = entries.find(
      (e) =>
        id === "api/" + e.name ||
        (id.startsWith("api/" + e.name + "/") &&
          e.items.some((item) => id === "api/" + e.name + "/" + item.name)),
    );
    let title;
    let body;
    if (guide) {
      title = guide.title;
      body = markdown(guide.body);
    } else if (entry) {
      const path = "api/" + entry.name;
      const item = entry.items.find((s) => id === path + "/" + s.name);
      const pkg = "@pqe-pro/" + entry.name;
      title = item?.name ?? pkg;
      if (item) {
        body = reference(entry, item);
      } else {
        const peers = Object.entries(entry.peers ?? {})
          .map(([name, v]) => escape(name + " " + v))
          .join(", ");
        body =
          "<p>" +
          escape(entry.description) +
          "</p>" +
          block("npm install " + entry.install, "sh") +
          link(routes[entry.name], "Integration guide →") +
          (peers ? "<p>Peer dependencies · " + peers + "</p>" : "") +
          "<h2>Exports</h2>" +
          entry.items
            .map(
              (s) =>
                `<div class="row">${link(path + "/" + s.name, s.name)}<code>${s.type ? "type" : "value"}</code></div>`,
            )
            .join("");
      }
    } else {
      title = "API reference";
      body =
        "<p>Choose an entry point or search for a symbol to find its import and TypeScript declaration.</p>" +
        entries
          .map(
            (e) =>
              `<section class="package">${link("api/" + e.name, "@pqe-pro/" + e.name)}<p>${escape(e.description)}</p></section>`,
          )
          .join("");
    }
    article.innerHTML =
      '<div class="eyebrow">' +
      link("api", "PQE / Documentation") +
      "</div><h1>" +
      escape(title) +
      "</h1>" +
      body;
    document.title = title + " · PQE";
    search.value = "";
    nav();
    outline(id);
  }
  search.oninput = nav;
  compact.onchange = nav;
  window.addEventListener("hashchange", render);
  render();
}
