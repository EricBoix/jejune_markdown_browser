const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

function activate(context) {
    vscode.commands.executeCommand('workbench.action.closeSidebar');

    // Yellow background for the document chunk that contains the mention.
    const chunkDecorationType = vscode.window.createTextEditorDecorationType({
        backgroundColor: 'rgba(255, 200, 0, 0.35)',
        isWholeLine: false,
    });
    // Green background for every occurrence of the node name / id in the document.
    const termDecorationType = vscode.window.createTextEditorDecorationType({
        backgroundColor: 'rgba(100, 200, 100, 0.45)',
        fontWeight: 'bold',
        isWholeLine: false,
    });
    context.subscriptions.push(chunkDecorationType, termDecorationType);

    startTriggerServer(context, chunkDecorationType, termDecorationType);
}

function startTriggerServer(context, chunkDecorationType, termDecorationType) {
    const server = http.createServer(async (req, res) => {
        const cors = {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
        };
        if (req.method === 'OPTIONS') {
            res.writeHead(204, cors);
            res.end();
            return;
        }
        try {
            const u = new URL(req.url, 'http://localhost');
            if (req.method !== 'GET') {
                res.writeHead(404, cors);
                res.end();
                return;
            }
            if (u.pathname === '/fetch') {
                const url = u.searchParams.get('url');
                const name = u.searchParams.get('name');
                if (!url || !name) {
                    res.writeHead(400, cors);
                    res.end('missing url or name');
                    return;
                }
                const destDir = '/config/docs-server';
                const destFile = path.join(destDir, `${name}.md`);
                if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
                const content = await fetchUrl(resolveInternalUrl(url));
                fs.writeFileSync(destFile, content, 'utf8');
                const size = Buffer.byteLength(content, 'utf8');
                // A reference is located by the docs server (the position table of
                // the clean markdown); the text is searched in the file as before,
                // for the nodes of a graph that carries no reference
                const reference = u.searchParams.get('reference');
                const text = u.searchParams.get('text');
                let range = null;
                if (reference) {
                    const located = await locateReference(url, reference, content);
                    if (located.error) {
                        // Never a silent default: a reference that does not resolve is an error
                        res.writeHead(located.status, { ...cors, 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: located.error }));
                        return;
                    }
                    range = located;
                } else if (text) {
                    range = findRange(content, text);
                }
                const { sl = 1, sc = 1, el = 1, ec = 1 } = range ?? {};
                res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ file: destFile, size, sl, sc, el, ec }));
            } else if (u.pathname === '/highlight') {
                const file = u.searchParams.get('file');
                if (!file) {
                    res.writeHead(400, cors);
                    res.end('missing file');
                    return;
                }
                const sl   = parseInt(u.searchParams.get('sl')) || 1;
                const sc   = parseInt(u.searchParams.get('sc')) || 1;
                const el   = parseInt(u.searchParams.get('el')) || sl;
                const ec   = parseInt(u.searchParams.get('ec')) || sc;
                const solo = u.searchParams.get('solo') === '1';
                const term = u.searchParams.get('term') || null;
                if (solo) {
                    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
                }
                await openFileAndHighlight(file, sl, sc, el, ec, term, chunkDecorationType, termDecorationType);
                res.writeHead(200, { ...cors, 'Content-Type': 'text/plain' });
                res.end('ok');
            } else if (u.pathname === '/openapi.yaml') {
                const spec = fs.readFileSync(path.join(__dirname, 'openapi.yaml'), 'utf8');
                res.writeHead(200, { ...cors, 'Content-Type': 'text/yaml' });
                res.end(spec);
            } else if (u.pathname === '/docs') {
                const html = fs.readFileSync(path.join(__dirname, 'docs.html'), 'utf8');
                res.writeHead(200, { ...cors, 'Content-Type': 'text/html' });
                res.end(html);
            } else {
                res.writeHead(404, cors);
                res.end();
            }
        } catch (e) {
            res.writeHead(500, cors);
            res.end(e.message);
        }
    });
    server.on('error', e => {
        if (e.code !== 'EADDRINUSE') {
            vscode.window.showErrorMessage(`uri-highlight: trigger server error: ${e.message}`);
        }
    });
    server.listen(8085, '0.0.0.0');
    context.subscriptions.push({ dispose: () => server.close() });
}

function findRange(content, text) {
    const lines = content.split('\n');
    for (let l = 0; l < lines.length; l++) {
        const col = lines[l].indexOf(text);
        if (col !== -1)
            return { sl: l + 1, sc: col + 1, el: l + 1, ec: col + text.length + 1 };
    }
    return null;
}

// The range of a positional reference in the markdown that was fetched, asked of
// the docs server that serves it: {sl, sc, el, ec}, or {status, error}.
// markdownUrl is that of /docs/{name}/markdown (see markdown-url of the server).
async function locateReference(markdownUrl, reference, content) {
    const parsed = new URL(markdownUrl);
    if (!parsed.pathname.endsWith('/markdown')) {
        return { status: 400, error: `not the url of a markdown of the docs server: ${markdownUrl}` };
    }
    parsed.pathname = parsed.pathname.replace(/\/markdown$/, `/references/${encodeURIComponent(reference)}/range`);
    parsed.search = '';
    let answer;
    try {
        answer = JSON.parse(await fetchUrl(resolveInternalUrl(parsed.href)));
    } catch (e) {
        const status = /HTTP (\d+)/.exec(e.message)?.[1];
        return { status: status ? parseInt(status) : 502, error: `reference ${reference}: ${e.message}` };
    }
    // The table describes one clean file: it is refused for any other
    const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    if (answer.markdown_hash !== hash) {
        return { status: 409, error: `reference ${reference}: the markdown fetched is not the one that the position table describes` };
    }
    const { sl, sc, el, ec } = answer;
    return { sl, sc, el, ec };
}

function resolveInternalUrl(url) {
    const internalBase = process.env.DOCS_SERVER_INTERNAL_URL;
    if (!internalBase) return url;
    try {
        const parsed = new URL(url);
        return internalBase.replace(/\/$/, '') + parsed.pathname + parsed.search + parsed.hash;
    } catch (e) {
        return url;
    }
}

function fetchUrl(url) {
    return new Promise((resolve, reject) => {
        const client = url.startsWith('https') ? require('https') : require('http');
        client.get(url, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            res.on('error', reject);
        }).on('error', reject);
    });
}

// Opens the file, selects the chunk range, and applies two decoration layers:
//   chunkDecorationType – covers the [sl,sc]→[el,ec] range (the source chunk)
//   termDecorationType  – covers every case-insensitive occurrence of `term`
async function openFileAndHighlight(file, sl, sc, el, ec, term, chunkDecorationType, termDecorationType) {
    const chunkStart = new vscode.Position(Math.max(0, sl - 1), Math.max(0, sc - 1));
    const chunkEnd   = new vscode.Position(Math.max(0, el - 1), Math.max(0, ec - 1));
    const selection  = new vscode.Selection(chunkStart, chunkEnd);
    try {
        const uri    = vscode.Uri.file(file);
        const doc    = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(doc, { selection, preview: false });

        editor.setDecorations(chunkDecorationType, [new vscode.Range(chunkStart, chunkEnd)]);

        const termRanges = [];
        if (term) {
            const termLower = term.toLowerCase();
            const lines     = doc.getText().split('\n');
            for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
                const lineLower   = lines[lineIndex].toLowerCase();
                let searchOffset  = 0;
                while (searchOffset < lineLower.length) {
                    const matchIndex = lineLower.indexOf(termLower, searchOffset);
                    if (matchIndex === -1) break;
                    termRanges.push(new vscode.Range(
                        new vscode.Position(lineIndex, matchIndex),
                        new vscode.Position(lineIndex, matchIndex + term.length)
                    ));
                    searchOffset = matchIndex + 1;
                }
            }
        }
        editor.setDecorations(termDecorationType, termRanges);
    } catch (err) {
        vscode.window.showErrorMessage(`uri-highlight: ${err.message}`);
    }
}

function deactivate() {}

module.exports = { activate, deactivate };
