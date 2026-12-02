// Server-private folders are inside the project folder that express.static
// serves to every signed-in account. This guard runs before that mount and
// answers 404 for them: the personal vault working copy (notes, its .git and
// git-crypt key), the data folder (databases, tokens, session secret) and any
// dot folder or dot file.
const path = require("node:path");

function privateRoots({ projectDir, vaultDir, dataDir }) {
  const roots = new Set(["vault", "data"]);
  for (const dir of [vaultDir, dataDir]) {
    if (!dir) continue;
    const relative = path.relative(projectDir, path.resolve(dir));
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) roots.add(relative.split(path.sep).join("/").toLowerCase());
  }
  return [...roots];
}

function isPrivatePath(requestPath, roots) {
  let decoded;
  try { decoded = decodeURIComponent(String(requestPath || "")); } catch { return true; }
  const segments = decoded.replace(/\\/g, "/").split("/").filter(Boolean).map((part) => part.toLowerCase());
  if (segments.some((part) => part.startsWith("."))) return true;
  const joined = segments.join("/");
  return roots.some((root) => joined === root || joined.startsWith(root + "/"));
}

function privatePathGuard(options) {
  const roots = privateRoots(options);
  return (req, res, next) => {
    if (!isPrivatePath(req.path, roots)) return next();
    res.status(404).type("text/plain").send("Not found");
  };
}

module.exports = { privatePathGuard, privateRoots, isPrivatePath };
