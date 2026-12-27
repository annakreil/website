(() => {
    if (location.protocol === "http:" && location.hostname !== "localhost") return location.replace(location.href.replace("http:", "https:"));

    const PAGES = ["about", "imprint", "privacy"];
    const FILE = { about: "about.html", imprint: "imprint.html", privacy: "privacy.html" };
    const IMAGES = ["jpg", "jpeg", "png", "webp", "gif", "avif"];
    const VIDEOS = ["mp4", "mov"];
    const MAX_MB = 35;
    const RAW = "https://raw.githubusercontent.com/annakreil/website/";

    const $ = id => document.getElementById(id);
    const view = $("view");

    let base = null;   // the website as it is now: { head, files, media, data }
    let draft = null;  // Anna's version: { site, projects, pages, look }
    let busy = false;
    let highest = 0;   // highest project number used so far, so none is ever used twice
    let lastTry = null; // files of the last publish, in case its answer got lost
    let liveCheck = 0;

    // ---------- small helpers ----------
    function h(tag, props = {}, ...children) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
            else if (k in el && k !== "list") el[k] = v;
            else el.setAttribute(k, v);
        }
        el.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
        return el;
    }

    const button = (text, onclick, props = {}) => h("button", { type: "button", onclick, ...props }, text);
    const ext = name => name.split(".").pop().toLowerCase();
    const isVideo = path => VIDEOS.includes(ext(path));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const nameOf = p => p.name.trim() || "untitled project";

    const go = hash => { if (location.hash === "#" + hash) render(); else location.hash = hash; };

    function move(list, from, to) {
        list.splice(to, 0, ...list.splice(from, 1));
    }

    let toastTimer;
    function toast(message, action, onaction) {
        clearTimeout(toastTimer);
        $("toast").replaceChildren(message, ...(action ? [button(action, () => { $("toast").hidden = true; onaction(); })] : []));
        $("toast").hidden = false;
        toastTimer = setTimeout(() => { $("toast").hidden = true; }, action ? 12000 : 7000);
    }

    // Resolves with the value of the chosen button, or null when closed with Escape
    function ask(title, body, choices) {
        const dialog = $("dialog");
        return new Promise(resolve => {
            let answer = null;
            dialog.replaceChildren(
                h("h2", {}, title), ...[body].flat(),
                h("div", { className: "dialog-actions" }, choices.map(([label, value], i) =>
                    button(label, () => { answer = value; dialog.close(); }, { className: i ? "" : "solid" })))
            );
            dialog.onclose = () => resolve(answer);
            if (dialog.open) dialog.close();
            dialog.showModal();
        });
    }

    // ---------- talking to the publishing service ----------
    const MESSAGES = {
        wrong_password: "that password isn't right. please try again.",
        too_many_attempts: "too many tries. please wait a minute and try again.",
        signed_out: "please sign in again.",
        not_configured: "the editor isn't fully set up yet: a password or key is missing.",
        github_token: "the editor's key to the website has run out and needs to be renewed. your changes are still here.",
        too_large: `a file is too large. the limit is ${MAX_MB} mb.`,
        offline: "no connection. please check your internet and try again. your changes are still here."
    };
    const explain = error => MESSAGES[error.code] || "something went wrong. please try again in a moment. your changes are still here.";

    async function api(path, body) {
        let response;
        try {
            response = await fetch(EDITOR_API.replace(/\/$/, "") + path, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
                    ...(path === "/login" ? {} : { Authorization: `Bearer ${sessionStorage.getItem("editorToken") || ""}` })
                },
                body: body === undefined || typeof body === "string" ? body : JSON.stringify(body)
            });
        } catch {
            throw Object.assign(new Error("offline"), { code: "offline" });
        }
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
            const code = result.error || "unknown";
            if (code === "signed_out") showLogin(MESSAGES.signed_out + (draft ? " your changes are still here." : ""));
            throw Object.assign(new Error(code), { code });
        }
        return result;
    }

    // ---------- signing in ----------
    function showLogin(message = "") {
        sessionStorage.removeItem("editorToken");
        if ($("dialog").open) $("dialog").close();
        $("login").hidden = false;
        $("login-message").textContent = message;
        $("login-password").value = "";
        $("login-password").focus();
    }

    $("login").addEventListener("submit", async e => {
        e.preventDefault();
        if (!EDITOR_API) return;
        const submit = $("login").querySelector("button");
        submit.disabled = true;
        $("login-message").textContent = "one moment…";
        try {
            const { token } = await api("/login", { password: $("login-password").value });
            sessionStorage.setItem("editorToken", token);
            if (!draft) await load();
            $("login").hidden = true;
        } catch (error) {
            $("login-message").textContent = draft || error.code in MESSAGES ? explain(error).replace(" your changes are still here.", "")
                : "the website couldn't be loaded. please try again in a moment.";
        } finally {
            submit.disabled = false;
        }
    });

    $("sign-out").addEventListener("click", async () => {
        if (changes().length && await ask("sign out?", h("p", {}, "your changes are not published yet and will be lost."),
            [["stay here", false], ["sign out", true]]) !== true) return;
        clearTimeout(stash.timer);
        await stash.write(null).catch(() => {});
        base = draft = null;
        $("editor").hidden = true;
        document.documentElement.removeAttribute("style");
        showLogin();
    });

    // ---------- loading ----------
    async function load() {
        const state = await api("/state");
        const kept = await stash.read().catch(() => null);
        if (!kept) return open(state);
        if (Object.keys(state.files).some(f => kept.files[f] !== state.files[f])) {
            open(state);
            await stash.write(null).catch(() => {});
            return toast("unpublished changes from last time couldn't be kept, because the website was changed since.");
        }
        kept.draft.projects.flatMap(filesOf).forEach(item => { if (item.file) item.url ||= URL.createObjectURL(item.file); });
        open(state, kept.draft);
        toast("your unpublished changes from last time are still here.");
    }

    // Keeps unpublished changes, new photos included, in this browser in case the page is closed or reloaded
    const stash = {
        run: (mode, action) => new Promise((resolve, reject) => {
            const request = indexedDB.open("anna-kreil-editor", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("draft");
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const transaction = db.transaction("draft", mode);
                const result = action(transaction.objectStore("draft"));
                transaction.oncomplete = () => { db.close(); resolve(result.result); };
                transaction.onerror = transaction.onabort = () => { db.close(); reject(transaction.error); };
            };
        }),
        read: () => stash.run("readonly", store => store.get("draft")),
        write: value => stash.run("readwrite", store => (value ? store.put(value, "draft") : store.delete("draft"))),
        later() {
            clearTimeout(stash.timer);
            stash.timer = setTimeout(() => {
                if (!draft || busy) return;
                // Preview addresses and upload receipts don't outlive the page
                const copies = new Map();
                const copy = item => {
                    if (item && !copies.has(item)) copies.set(item, { path: item.path, ...(item.file && { file: item.file }) });
                    return item && copies.get(item);
                };
                const value = changes().length && {
                    files: base.files,
                    draft: { ...draft, projects: draft.projects.map(p => ({ ...p, cover: copy(p.cover), media: p.media.map(copy) })) }
                };
                stash.write(value).catch(error => console.warn("Unpublished changes could not be kept.", error));
            }, 600);
        }
    };

    function open(state, keptDraft) {
        base = { ...state, data: Content.readData(state.files["data.js"]) };
        draft = keptDraft || makeDraft();
        // Folders count too, even when no project uses them any more
        highest = Math.max(highest, ...[...base.data.projects, ...draft.projects].map(p => parseInt(p.id)),
            ...base.media.map(path => Number(path.match(/^images\/projekt(\d+)\//)?.[1] || 0)));
        applyLook();
        $("editor").hidden = false;
        leaveMissingProject();
    }

    const mediaItem = path => ({ path });

    function makeDraft() {
        const { site, projects } = structuredClone(base.data);
        return {
            site: { intro: "work by anna kreil", password: "2026", ...site },
            projects: projects.map(p => ({
                ...p,
                name: p.name || "", roles: p.roles || "", text: p.text || "", credits: p.credits || "",
                cover: p.cover ? mediaItem(p.cover) : null,
                media: (p.media || []).map(file => mediaItem(folder(p.id) + file))
            })),
            pages: Object.fromEntries(PAGES.map(name => [name, Content.readPage(base.files[FILE[name]])])),
            look: Content.readLook(base.files["style.css"])
        };
    }

    const folder = id => `images/projekt${parseInt(id)}/`;

    // What a project still needs before visitors can see it. Until then it is private.
    const missing = p => [!p.name.trim() && "a name", !p.cover && "a cover", !p.media.length && "a photo or video"].filter(Boolean);
    const isPrivate = p => !!p.private || missing(p).length > 0;

    // Projects in the shape data.js stores them
    const plain = p => ({ ...p, private: isPrivate(p) || undefined, cover: p.cover ? p.cover.path : "", media: p.media.map(m => m.path.split("/").pop()) });
    const filesOf = p => [p.cover, ...p.media].filter(Boolean);

    // ---------- what is different from the website ----------
    function changes() {
        if (!draft) return [];
        const original = makeDraft();
        const list = [];
        const before = new Map(original.projects.map(p => [p.id, p]));
        const after = new Map(draft.projects.map(p => [p.id, p]));
        draft.projects.forEach(p => {
            const old = before.get(p.id);
            if (!old) list.push(`new project: ${nameOf(p)}${isPrivate(p) ? " (private, visitors don't see it)" : ""}`);
            else if (isPrivate(p) !== isPrivate(old)) list.push(`${isPrivate(p) ? "now private" : "now on the website"}: ${nameOf(p)}`);
            else if (!same(plain(p), plain(old))) list.push(`changed: ${nameOf(p)}`);
        });
        original.projects.forEach(p => { if (!after.has(p.id)) list.push(`deleted: ${nameOf(p)}`); });
        const kept = original.projects.filter(p => after.has(p.id)).map(p => p.id);
        if (!same(kept, draft.projects.filter(p => before.has(p.id)).map(p => p.id))) list.push("new order of projects");
        PAGES.forEach(name => { if (!same(original.pages[name], draft.pages[name])) list.push(`changed page: ${name}`); });
        if (!same(original.look, draft.look)) list.push("changed colours or layout");
        if (original.site.intro !== draft.site.intro) list.push("changed opening text");
        if (original.site.password !== draft.site.password) list.push("changed visitor password");
        return list;
    }

    function touch(status) {
        const count = changes().length;
        $("bar").classList.toggle("dirty", count > 0);
        $("bar-status").textContent = status || (count ? `${count} ${count === 1 ? "change" : "changes"} not published yet` : "everything is published");
        $("publish").hidden = $("discard").hidden = !count;
        $("visit").hidden = count > 0;
        stash.later();
    }

    window.addEventListener("beforeunload", e => { if (changes().length) e.preventDefault(); });

    $("discard").addEventListener("click", async () => {
        const yes = await ask("undo all changes?", h("p", {}, "everything goes back to how the website is right now."),
            [["keep my changes", false], ["undo all", true]]);
        if (!yes) return;
        draft = makeDraft();
        $("toast").hidden = true;
        applyLook();
        leaveMissingProject();
    });

    // ---------- showing the right screen ----------
    function leaveMissingProject() {
        const missing = location.hash.startsWith("#project-") && !draft.projects.some(p => location.hash === `#project-${p.id}`);
        go(missing ? "work" : location.hash.slice(1) || "work");
    }

    function render() {
        if (!draft) return;
        const [tab, id] = location.hash.slice(1).split("-");
        const project = tab === "project" && draft.projects.find(p => p.id === id);
        document.querySelectorAll("#tabs a").forEach(a => {
            a.classList.toggle("active", a.hash === (project ? "#work" : location.hash || "#work"));
        });
        view.className = "";
        if (project) renderProject(project);
        else if (PAGES.includes(tab)) renderPage(tab);
        else if (tab === "look") renderLook();
        else renderWork();
        touch();
        view.querySelectorAll("textarea").forEach(fit);
    }

    window.addEventListener("hashchange", () => { render(); window.scrollTo(0, 0); });
    window.addEventListener("resize", () => view.querySelectorAll("textarea").forEach(fit));

    function fit(area) {
        area.style.height = "auto";
        area.style.height = area.scrollHeight + 2 + "px";
    }

    function field(object, key, props = {}, oneLine = false) {
        const el = h("textarea", {
            className: "field", rows: 1, value: object[key], spellcheck: false, ...props,
            oninput: () => {
                if (oneLine && /\n/.test(el.value)) el.value = el.value.replace(/\s*\n\s*/g, " ");
                object[key] = el.value;
                fit(el);
                touch();
            },
            onkeydown: e => { if (oneLine && e.key === "Enter") e.preventDefault(); }
        });
        return el;
    }

    function preview(item) {
        const src = item.url || "../" + item.path;
        // A file published a moment ago can take a minute to reach the website, GitHub has it at once
        const fallback = e => {
            if (item.url || e.target.dataset.retried) return;
            e.target.dataset.retried = "1";
            e.target.src = RAW + base.head + "/" + item.path;
        };
        return isVideo(item.path)
            ? h("video", { src: src + "#t=0.1", muted: true, playsInline: true, loop: true, preload: "metadata", onerror: fallback })
            : h("img", { src, alt: "", loading: "lazy", draggable: false, onerror: fallback });
    }

    const picture = item => [preview(item), isVideo(item.path) && h("span", { className: "badge" }, "video")];

    // Drag and drop that also works by touch (press and hold)
    function sortable(container, selector, onmove) {
        new Sortable(container, {
            draggable: selector,
            filter: ".controls",
            preventOnFilter: false,
            animation: 200,
            delay: 200,
            delayOnTouchOnly: true,
            touchStartThreshold: 5,
            forceFallback: true,
            fallbackTolerance: 5,
            fallbackOnBody: true,
            scrollSensitivity: 90,
            onEnd: e => { if (e.oldDraggableIndex !== e.newDraggableIndex) onmove(e.oldDraggableIndex, e.newDraggableIndex); }
        });
    }

    // ---------- work ----------
    function renderWork() {
        const list = draft.projects;
        const shift = (i, to) => {
            const id = list[i].id;
            move(list, i, to);
            render();
            view.querySelector(`[data-id="${id}"] .${to < i ? "back" : "on"}`)?.focus();
        };
        const grid = h("div", { className: "grid-container editing" },
            list.map((p, i) => h("div", { className: "tile", "data-id": p.id },
                h("button", { type: "button", className: "open", "aria-label": `edit ${nameOf(p)}`, onclick: () => go(`project-${p.id}`) },
                    h("div", { className: "image-wrapper" }, p.cover ? picture(p.cover) : h("span", { className: "no-cover" }, "no cover yet")),
                    isPrivate(p) && h("span", { className: "badge private" }, "private")),
                h("div", { className: "tile-name", onclick: () => go(`project-${p.id}`) }, nameOf(p)),
                h("div", { className: "controls" },
                    button("edit", () => go(`project-${p.id}`)),
                    button("←", () => shift(i, i - 1), { className: "back", disabled: i === 0, "aria-label": `move ${nameOf(p)} forward`, title: "move" }),
                    button("→", () => shift(i, i + 1), { className: "on", disabled: i === list.length - 1, "aria-label": `move ${nameOf(p)} back`, title: "move" }),
                    button("delete", () => removeProject(p), { "aria-label": `delete ${nameOf(p)}` })))),
            button("+ add project", () => addProject(list.length), { className: "add-tile" })
        );
        view.replaceChildren(
            h("div", { className: "intro-line" },
                h("span", {}, "click a project to edit it. drag it, or use the arrows, to change the order."),
                button("+ add project", () => addProject(0), { className: "text-button" })),
            grid
        );
        sortable(grid, ".tile", (from, to) => { move(list, from, to); render(); });
    }

    function addProject(position) {
        const id = String(++highest).padStart(2, "0");
        draft.projects.splice(position, 0, { id, private: true, name: "", roles: "", text: "", credits: "", cover: null, media: [] });
        go(`project-${id}`);
    }

    function removeProject(project) {
        const position = draft.projects.indexOf(project);
        draft.projects.splice(position, 1);
        if (location.hash.startsWith("#project-")) go("work");
        else render();
        toast(`“${nameOf(project)}” deleted.`, "bring it back", () => {
            if (!draft || draft.projects.some(p => p.id === project.id)) return;
            draft.projects.splice(position, 0, project);
            render();
        });
    }

    // ---------- one project ----------
    // Says whether visitors see the project, with the button to change that
    function visibility(project) {
        const box = h("div", { className: "visibility" });
        const update = () => {
            const open = missing(project), hidden = isPrivate(project);
            box.replaceChildren(
                h("span", { role: "status" }, !hidden ? "visitors see this project on the website."
                    : `private. visitors don't see this project.${open.length ? ` it still needs ${open.join(" and ")}.` : ""}`),
                button(hidden ? "show on the website" : "make private", () => {
                    project.private = !hidden;
                    update();
                    touch();
                }, { className: "text-button", hidden: hidden && open.length > 0 }));
            box.classList.toggle("hidden-project", hidden);
        };
        update();
        return { box, update };
    }

    function renderProject(project) {
        const seen = visibility(project);
        const { media } = project;
        const shots = media.map((item, i) => h("div", { className: "shot" },
            h("div", { className: "frame" }, picture(item)),
            h("div", { className: "controls" },
                button("←", () => { move(media, i, i - 1); render(); }, { disabled: i === 0, "aria-label": "move forward", title: "move" }),
                button("→", () => { move(media, i, i + 1); render(); }, { disabled: i === media.length - 1, "aria-label": "move back", title: "move" }),
                button("use as cover", () => { project.cover = item; render(); }, { disabled: project.cover?.path === item.path }),
                button("remove", () => {
                    media.splice(i, 1);
                    render();
                    toast(`${isVideo(item.path) ? "video" : "photo"} removed.`, "bring it back", () => {
                        if (media.includes(item)) return;
                        media.splice(i, 0, item);
                        render();
                    });
                }))));

        const gallery = h("div", { className: "gallery" }, shots,
            button("+ add photos or videos", () => pick(true, files => addMedia(project, files)), { className: "add-tile" }));

        view.className = "project-edit";
        view.replaceChildren(
            button("← all projects", () => go("work"), { className: "text-button" }),
            seen.box,
            h("div", { className: "project-top" },
                h("div", { className: "project-words", oninput: seen.update },
                    field(project, "name", { className: "field name", placeholder: "project name", "aria-label": "project name"}, true),
                    field(project, "text", { placeholder: "write about the project", "aria-label": "text" }),
                    h("hr", { className: "project-divider" }),
                    h("span", { className: "label" }, "credits"),
                    field(project, "credits", { placeholder: "agency and team", "aria-label": "credits" }),
                    h("hr", { className: "project-divider" }),
                    h("span", { className: "label" }, "your roles"),
                    field(project, "roles", { placeholder: "visual direction | concept | art direction", "aria-label": "your roles" }, true)),
                h("div", { className: "cover-edit" },
                    h("span", { className: "label" }, "cover on the work page"),
                    h("div", { className: "image-wrapper" }, project.cover ? picture(project.cover) : h("span", { className: "no-cover" }, "no cover yet")),
                    button(project.cover ? "change cover" : "choose cover", () => pick(false, files => addFiles(project, files, item => { project.cover = item; })), { className: "text-button" }))),
            h("span", { className: "label" }, "photos and videos. drag them, or use the arrows, to change the order."),
            gallery,
            h("div", { className: "project-end" }, button("delete this project", () => removeProject(project), { className: "text-button" }))
        );
        sortable(gallery, ".shot", (from, to) => { move(media, from, to); render(); });
    }

    // Files can also be dropped from the desktop anywhere on a project
    const dropTarget = () => draft && !busy && $("login").hidden && !$("dialog").open && draft.projects.find(p => location.hash === `#project-${p.id}`);
    const hasFiles = e => [...(e.dataTransfer?.types || [])].includes("Files");
    window.addEventListener("dragover", e => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        view.classList.toggle("dropping", !!dropTarget());
    });
    window.addEventListener("dragleave", e => { if (!e.relatedTarget) view.classList.remove("dropping"); });
    window.addEventListener("drop", e => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        view.classList.remove("dropping");
        const project = dropTarget();
        if (project) addMedia(project, [...e.dataTransfer.files]);
    });

    function pick(multiple, onfiles) {
        const input = h("input", { type: "file", multiple, accept: [...IMAGES, ...VIDEOS].map(e => "." + e).join(",") });
        input.addEventListener("change", () => { if (input.files.length) onfiles([...input.files]); });
        input.click();
    }

    const addMedia = (project, files) => addFiles(project, files, item => {
        project.media.push(item);
        if (!project.cover) project.cover = item;
    });

    // Nothing can be clicked or published until every file is checked
    async function addFiles(project, files, use) {
        const notes = [];
        lock(true);
        try {
            for (const [i, file] of files.entries()) {
                touch(`adding ${i + 1} of ${files.length}…`);
                try {
                    use(await readFile(project, file));
                    if (ext(file.name) === "mov") notes.push(`“${file.name}” was added, but mov videos don't play for everyone. mp4 is safer.`);
                } catch (error) {
                    notes.push(`“${file.name}” wasn't added. ${error.message}`);
                }
            }
        } finally {
            lock(false);
        }
        render();
        if (notes.length) ask("about your files", notes.map(note => h("p", {}, note)), [["ok", true]]);
    }

    function lock(on) {
        busy = on;
        document.body.inert = on;
    }

    // Checks a chosen file and gives it a safe, unique name on the website
    async function readFile(project, file) {
        const type = ext(file.name);
        if (["heic", "heif"].includes(type)) throw new Error("browsers can't show heic photos. please export it as jpg.");
        if (![...IMAGES, ...VIDEOS].includes(type)) throw new Error("please use jpg, png, webp, gif or avif photos, and mp4 or mov videos.");
        if (file.size > MAX_MB * 1048576) throw new Error(`it has ${Math.ceil(file.size / 1048576)} mb, the limit is ${MAX_MB} mb. please export a smaller version.`);
        const url = URL.createObjectURL(file);
        if (!await canShow(url, isVideo(file.name))) {
            URL.revokeObjectURL(url);
            throw new Error(isVideo(file.name) ? "this browser can't play it, so some visitors couldn't either. please export it as mp4 (h.264)." : "the file seems to be damaged.");
        }
        const slug = file.name.replace(/\.[^.]*$/, "").normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase() || "file";
        const unique = crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
        return { path: `${folder(project.id)}${slug}-${unique}.${type}`, url, file };
    }

    function canShow(url, video) {
        return new Promise(resolve => {
            const el = video ? h("video", { preload: "metadata", muted: true }) : new Image();
            // Phones that save power may not load a video at all; that says nothing about the file
            const timer = setTimeout(() => resolve(true), 10000);
            const done = ok => { clearTimeout(timer); resolve(ok); };
            el.addEventListener(video ? "loadedmetadata" : "load", () => done(!video || el.videoWidth > 0));
            el.addEventListener("error", () => done(false));
            el.src = url;
        });
    }

    // ---------- about, imprint, privacy ----------
    function renderPage(name) {
        const blocks = draft.pages[name];
        const add = tag => {
            // New text goes above the closing line (contact link or copyright)
            const last = blocks[blocks.length - 1];
            const at = last && last.cls ? blocks.length - 1 : blocks.length;
            blocks.splice(at, 0, { tag, cls: "", text: "" });
            render();
            view.querySelectorAll(".block textarea")[at].focus();
        };
        const kinds = { h1: "title", h3: "heading", p: "paragraph", a: "contact e-mail" };
        view.className = "page-edit";
        view.replaceChildren(
            h("div", { className: "intro-line" }, "click any text to change it. e-mail addresses become links by themselves."),
            ...blocks.map((block, i) => h("div", { className: "block" },
                block.tag === "a" && h("span", { className: "label" }, "contact e-mail"),
                field(block, "text", { className: `field ${block.tag}`, placeholder: kinds[block.tag] || "text", "aria-label": kinds[block.tag] || "text" }, block.tag !== "p"),
                h("div", { className: "controls" },
                    button("↑", () => { move(blocks, i, i - 1); render(); }, { disabled: i === 0, "aria-label": "move up", title: "move up" }),
                    button("↓", () => { move(blocks, i, i + 1); render(); }, { disabled: i === blocks.length - 1, "aria-label": "move down", title: "move down" }),
                    button("remove", () => {
                        blocks.splice(i, 1);
                        render();
                        toast("text removed.", "bring it back", () => {
                            if (blocks.includes(block)) return;
                            blocks.splice(i, 0, block);
                            render();
                        });
                    })))),
            h("div", { className: "add-row" },
                button("+ add paragraph", () => add("p"), { className: "text-button" }),
                button("+ add heading", () => add("h3"), { className: "text-button" }),
                name === "about" && !blocks.some(b => b.tag === "a") && button("+ add contact e-mail", () => {
                    blocks.push({ tag: "a", cls: "about-contact-link", text: "" });
                    render();
                }, { className: "text-button" }),
                name !== "about" && !blocks.some(b => b.tag === "h1") && button("+ add title", () => {
                    blocks.unshift({ tag: "h1", cls: "", text: "" });
                    render();
                }, { className: "text-button" }))
        );
    }

    // ---------- look ----------
    function applyLook() {
        const root = document.documentElement.style;
        root.setProperty("--color-cream", draft.look.background);
        root.setProperty("--color-brown", draft.look.text);
        root.setProperty("--grid-columns", draft.look.columns);
    }

    function brightness(hex) {
        const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
            .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    function renderLook() {
        const { look, site } = draft;
        const warning = h("p", { role: "status" });
        const check = () => {
            const [a, b] = [brightness(look.background), brightness(look.text)].sort((x, y) => y - x);
            warning.textContent = (a + 0.05) / (b + 0.05) < 2.5 ? "these two colours are very close, the text will be hard to read." : "";
        };
        const colour = key => h("input", {
            type: "color", value: look[key], "aria-label": `${key} colour`,
            oninput: e => { look[key] = e.target.value; applyLook(); check(); touch(); }
        });
        const setting = (title, text, ...content) => h("section", { className: "setting" }, h("h2", {}, title), h("p", {}, text), ...content);
        view.className = "page-edit";
        view.replaceChildren(
            h("div", { className: "intro-line" }, "colours change here right away, so you can see how they look. visitors see them after you publish."),
            setting("colours", "for the whole website.",
                h("p", {}, colour("background"), "background"),
                h("p", {}, colour("text"), "text"),
                warning,
                button("back to the original colours", () => {
                    Object.assign(look, { background: "#f9f8f6", text: "#9e7f65" });
                    applyLook();
                    render();
                }, { className: "text-button" })),
            setting("projects per row", "on computers. phones always show one.",
                h("div", { className: "choices" }, ["2", "3", "4", "5"].map(n =>
                    button(n, () => { look.columns = n; applyLook(); render(); }, { "aria-pressed": String(look.columns === n) })))),
            setting("opening text", "types itself when someone opens the website.",
                field(site, "intro", { "aria-label": "opening text" }, true)),
            setting("visitor password", "visitors type this to see the website. it isn't the password for this editor.",
                field(site, "password", { className: "field exact", "aria-label": "visitor password", autocapitalize: "none" }, true))
        );
        check();
    }

    // ---------- publishing ----------
    function problems() {
        const list = [];
        if (!draft.site.password.trim()) list.push(["the visitor password is empty.", "look"]);
        const contact = draft.pages.about.find(b => b.tag === "a");
        if (contact && contact.text.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.text.trim())) {
            list.push(["the contact e-mail on the about page isn't complete.", "about"]);
        }
        return list;
    }

    // Only the files that really change, written on top of `files`
    function changedFiles(files) {
        const original = makeDraft();
        const text = {};
        const before = Content.writeData(original.site, original.projects.map(plain));
        if (before !== Content.writeData(draft.site, draft.projects.map(plain))) {
            const eol = files["data.js"].includes("\r\n") ? "\r\n" : "\n";
            text["data.js"] = Content.writeData(draft.site, draft.projects.map(plain), eol);
        }
        PAGES.forEach(name => {
            if (!same(original.pages[name], draft.pages[name])) text[FILE[name]] = Content.writePage(files[FILE[name]], draft.pages[name]);
        });
        if (!same(original.look, draft.look)) text["style.css"] = Content.writeLook(files["style.css"], draft.look);
        return text;
    }

    const toBase64 = file => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1] || "");
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });

    $("publish").addEventListener("click", async () => {
        if (busy) return;
        draft.site.password = draft.site.password.trim(); // phone keyboards like to add a space
        const [problem] = problems();
        if (problem) {
            await ask("almost there", h("p", {}, problem[0]), [["take me there", true]]);
            go(problem[1]);
            return;
        }
        const list = changes();
        const yes = await ask("publish these changes?", h("ul", {}, list.map(c => h("li", {}, c))), [["publish", true], ["not yet", false]]);
        if (yes) publish(list);
    });

    // Everything one publish consists of
    function plan() {
        const used = new Map(draft.projects.flatMap(filesOf).map(item => [item.path, item]));
        const wasUsed = new Set(makeDraft().projects.flatMap(filesOf).map(item => item.path));
        return {
            used,
            uploads: [...used.values()].filter(item => item.file && !base.media.includes(item.path)),
            text: changedFiles(base.files),
            // Only files that a project used until now, and only names the service accepts
            remove: base.media.filter(path => wasUsed.has(path) && !used.has(path) && /^images\/projekt\d+\/[\w-][\w.-]*$/.test(path))
        };
    }

    async function publish(list) {
        lock(true);
        $("toast").hidden = true; // no bringing back what is about to be removed
        try {
            let next = plan();
            for (const [i, item] of next.uploads.entries()) {
                touch(`uploading ${i + 1} of ${next.uploads.length}…`);
                item.sha ||= (await api("/blob", JSON.stringify({ content: await toBase64(item.file), encoding: "base64" }))).sha;
            }
            touch("publishing…");
            const send = head => {
                const earlier = lastTry;
                lastTry = next.text;
                return api("/publish", {
                    head, message: `Editor: ${list.join(", ")}`, text: next.text,
                    media: next.uploads.map(({ path, sha }) => ({ path, sha })), remove: next.remove
                }).catch(error => {
                    if (error.code === "changed_elsewhere") lastTry = earlier;
                    throw error;
                });
            };

            let head;
            try {
                ({ head } = await send(base.head));
            } catch (error) {
                if (error.code !== "changed_elsewhere") throw error;
                const newest = await api("/state");
                const matches = files => files && Object.keys(files).length > 0 && Object.keys(files).every(f => newest.files[f] === files[f]);
                if (matches(next.text)) head = newest.head; // it had worked, only the answer got lost
                else if (matches(lastTry)) {
                    // The try before had worked. Continue from there with what changed since.
                    base = { ...newest, data: Content.readData(newest.files["data.js"]) };
                    next = plan();
                    ({ head } = await send(newest.head));
                } else if (Object.keys(next.text).every(f => newest.files[f] === base.files[f])) ({ head } = await send(newest.head));
                else return await conflict(newest);
                Object.assign(base.files, newest.files);
                base.media = newest.media;
            }

            lastTry = null;
            Object.assign(base.files, next.text);
            base.head = head;
            base.media = [...new Set([...base.media.filter(p => !next.remove.includes(p)), ...next.uploads.map(u => u.path)])];
            base.data = Content.readData(base.files["data.js"]);
            // Take over exactly what was saved, but keep the previews of new files
            draft = makeDraft();
            const keep = item => next.used.get(item.path) || item;
            draft.projects.forEach(p => { p.cover = p.cover && keep(p.cover); p.media = p.media.map(keep); });
            lock(false);
            render();
            waitUntilLive(next.text);
        } catch (error) {
            console.error(error);
            lock(false);
            touch();
            if (error.code !== "signed_out") await ask("not published", h("p", {}, explain(error)), [["ok", true]]);
        } finally {
            lock(false);
        }
    }

    async function conflict(newest) {
        lock(false);
        touch();
        const choice = await ask("the website changed in the meantime",
            h("p", {}, "someone published other changes to the same part while you were editing, maybe in another window. to be safe, nothing of yours was published. you can stay here and copy your texts, or load the newest version and make your changes again."),
            [["stay here", false], ["load the newest version", true]]);
        if (choice) open(newest);
    }

    // The website needs a moment to update. Fetching with "reload" also refreshes this browser's own copy.
    async function waitUntilLive(text) {
        const check = ++liveCheck;
        const status = message => { if (check === liveCheck && draft && !changes().length) touch(message); };
        status("published. the website updates in about a minute…");
        for (let i = 0; i < 40; i++) {
            await new Promise(r => setTimeout(r, 6000));
            if (check !== liveCheck) return;
            try {
                const live = await Promise.all(Object.keys(text).map(f => fetch("../" + f, { cache: "reload" }).then(r => r.text())));
                if (live.every((content, i) => content === Object.values(text)[i])) return status("published and online.");
            } catch { /* try again */ }
            status("published. the website updates in about a minute…");
        }
        status("published. the website is taking longer than usual to update.");
    }

    // ---------- start ----------
    if (!EDITOR_API) showLogin("the editor isn't connected yet.");
    else if (sessionStorage.getItem("editorToken")) {
        $("login-message").textContent = "one moment…";
        load().then(() => { $("login").hidden = true; }, error => {
            if (error.code !== "signed_out") $("login-message").textContent = explain(error).replace(" your changes are still here.", "");
        });
    } else showLogin();
})();
