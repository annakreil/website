// Reads the website's own files into plain objects and writes them back.
// No network and no page elements in here, so every step is easy to check.
const Content = (() => {
    const MARKERS = /(<!-- editor:start -->)([\s\S]*?)([ \t]*<!-- editor:end -->)/;
    const KEYS = ["id", "private", "name", "roles", "text", "credits", "cover", "media"];

    // --- data.js: site settings and projects ---
    function readData(source) {
        // data.js is the site's own script; the public pages run it the same way.
        return new Function(`${source}
            ;return { site: typeof site === "undefined" ? {} : site, projects };`)();
    }

    function writeData(site, projects, eol = "\n") {
        const key = k => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
        const value = v => (Array.isArray(v) ? `[${v.map(x => JSON.stringify(x)).join(", ")}]` : JSON.stringify(v));
        const pairs = Object.entries(site).map(([k, v]) => `${key(k)}: ${value(v)}`).join(", ");
        const items = projects.map(p => {
            const keys = [...KEYS, ...Object.keys(p).filter(k => !KEYS.includes(k))].filter(k => p[k] !== undefined);
            return `    {\n${keys.map(k => `        ${key(k)}: ${value(p[k])}`).join(",\n")}\n    }`;
        });
        return `const site = { ${pairs} };\n\nconst projects = [\n${items.join(",\n")}\n];\n`.replace(/\n/g, eol);
    }

    // --- about / imprint / privacy: a list of headings and paragraphs ---
    const squash = s => s.replace(/\s+/g, " ");

    function inlineText(node) {
        let out = "";
        node.childNodes.forEach(child => {
            if (child.nodeName === "BR") out += "\n";
            else if (child.nodeName === "A") {
                const label = squash(child.textContent).trim();
                const href = child.getAttribute("href") || "";
                out += href === label || href === `mailto:${label}` ? label : `[${label}](${href})`;
            } else if (child.nodeType === 3) out += squash(child.data);
            else out += inlineText(child);
        });
        return out;
    }

    function readPage(html) {
        const match = html.match(MARKERS);
        if (!match) throw new Error("This page has no editable part.");
        const doc = new DOMParser().parseFromString(match[2], "text/html");
        return [...doc.body.children].map(el => ({
            tag: el.localName,
            cls: el.className,
            text: inlineText(el).replace(/ *\n */g, "\n").trim()
        }));
    }

    const escape = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const LINKS = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(https?:\/\/(?:[^\s<>"()]|\([^\s<>"()]*\))*(?:[^\s<>"().,;:!?]|\([^\s<>"()]*\)))|([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g;

    function inlineHTML(text) {
        let out = "", last = 0;
        for (const m of text.matchAll(LINKS)) {
            const href = m[2] || m[3] || `mailto:${m[4]}`;
            out += escape(text.slice(last, m.index)) + `<a href="${escape(href)}">${escape(m[1] || m[3] || m[4])}</a>`;
            last = m.index + m[0].length;
        }
        return (out + escape(text.slice(last))).replace(/\n/g, "<br>\n" + " ".repeat(16));
    }

    function writePage(html, blocks) {
        const lines = blocks.filter(b => b.text.trim()).map(b => {
            const text = b.text.trim();
            const cls = b.cls ? ` class="${escape(b.cls)}"` : "";
            if (b.tag === "a") return `<a href="mailto:${escape(text)}"${cls}>${escape(text)}</a>`;
            return `<${b.tag}${cls}>${inlineHTML(text)}</${b.tag}>`;
        });
        const body = "\n" + lines.map(l => " ".repeat(12) + l + "\n").join("");
        return html.replace(MARKERS, (_, start, old, end) => start + body + end);
    }

    // --- style.css: the values at the top of the file ---
    const variable = name => new RegExp(`(--${name}:\\s*)([^;]+)(;)`);
    const LOOK = { background: "color-cream", text: "color-brown", columns: "grid-columns" };

    function readLook(css) {
        return Object.fromEntries(Object.entries(LOOK).map(([k, name]) => [k, css.match(variable(name))[2].trim()]));
    }

    function writeLook(css, look) {
        return Object.entries(LOOK).reduce((out, [k, name]) => out.replace(variable(name), (_, a, old, c) => a + look[k] + c), css);
    }

    return { readData, writeData, readPage, writePage, readLook, writeLook };
})();
