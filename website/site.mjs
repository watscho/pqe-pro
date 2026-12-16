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
  const { entries, guides, board } = JSON.parse($("#data").textContent);
  const slug = (title) => title.toLowerCase().replaceAll(".", "").replaceAll(" ", "-");
  const block = (code) =>
    `<div class="snippet"><button data-copy>Copy</button><pre>${escape(code.trim())}</pre></div>`;
  const link = (id, label) =>
    `<a href="#${id}" ${(location.hash.slice(1) || "quick-start") === id ? 'aria-current="page"' : ""}>${escape(label)}</a>`;
  const markdown = (body) =>
    body
      .split(/^```\w*\s*$/m)
      .map((part, i) =>
        i % 2
          ? block(part)
          : part
              .trim()
              .split(/\n\n+/)
              .filter(Boolean)
              .map(
                (p) =>
                  "<p>" +
                  escape(p)
                    .replace(/`([^`]+)`/g, "<code>$1</code>")
                    .replace(/\[([^\]]+)\]\((https:\/\/[^)]+|#[^)]+)\)/g, '<a href="$2">$1</a>') +
                  "</p>",
              )
              .join(""),
      )
      .join("");
  const quick = {
    title: "Quick start",
    body: `Run the Board example locally to see a complete request without a database. The smoke test starts a temporary HTTPS service, queries it from Node, renders React on the server and checks shutdown.

\`\`\`sh
git clone https://github.com/watscho/pqe-pro.git
cd pqe-pro/examples/board
\`\`\`

${board}

## Read the response

Expect one \`initial\` with board items, one \`patch\` for activity and one \`complete\`. Check the completion outcome before treating the page as successful. A stream that ends early is interrupted. Keep unavailable counts distinct from zero.

## Use your own data

Start with [the query definition](#a-query). Replace the contract schemas, register a source and call it from your loaders. Keep the example's fixed identity on loopback. Authenticate real callers on the server and authorize each query. Then connect [a React client](#a-react-client) or use [the browser store](#api/browser).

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
          if (item.name.toLowerCase().includes(term)) {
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
  function render() {
    const id = location.hash.slice(1) || "quick-start";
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
      body = guide.body
        .split(/^## (.+)$/m)
        .map((part, i) => (i % 2 ? "<h2>" + escape(part) + "</h2>" : markdown(part)))
        .join("");
    } else if (entry) {
      const path = "api/" + entry.name;
      const item = entry.items.find((s) => id === path + "/" + s.name);
      const pkg = "@pqe-pro/" + entry.name;
      title = item?.name ?? pkg;
      if (item) {
        body =
          link(path, pkg) +
          "<h2>Import</h2>" +
          block(`import ${item.type ? "type " : ""}{ ${item.name} } from "${pkg}";`) +
          "<h2>Declaration</h2>" +
          block(item.code) +
          `<a href="https://github.com/watscho/pqe-pro/blob/main/${item.source}">View source ↗</a>`;
        const references = guides.filter((g) => g.body.split(/\W+/).includes(item.name));
        if (references.length) {
          body +=
            "<h2>In the guides</h2>" +
            references.map((g) => "<p>" + link(slug(g.title), g.title) + "</p>").join("");
        }
      } else {
        const peers = Object.entries(entry.peers ?? {})
          .map(([name, v]) => escape(name + " " + v))
          .join(", ");
        body =
          "<p>" +
          escape(entry.description) +
          "</p>" +
          block("npm install @pqe-pro/" + entry.name.split("/")[0]) +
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
    window.scrollTo(0, 0);
  }
  search.oninput = nav;
  compact.onchange = nav;
  window.addEventListener("hashchange", render);
  render();
}
