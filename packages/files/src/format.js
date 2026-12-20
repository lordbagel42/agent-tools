// Readable output for terminals. Scripts and agents get JSON whenever stdout is
// not a terminal or --json is passed.

// Server-provided text can carry terminal controls; show them as escapes.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g;

export function size(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`;
}

export function relative(time, now) {
  const minutes = Math.round((time - now) / 60000);
  if (minutes <= 0) return "expired";
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} hour${hours === 1 ? "" : "s"}`;
  return `in ${Math.round(hours / 24)} days`;
}

export function render(action, result, { color, secrets = [], now }) {
  const clean = (value) => {
    let text = String(value);
    for (const secret of secrets)
      if (secret) text = text.split(secret).join("[redacted]");
    return text.replace(
      CONTROL,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  };
  const bold = (text) => (color ? `\u001b[1m${text}\u001b[22m` : text);
  const dim = (text) => (color ? `\u001b[2m${text}\u001b[22m` : text);
  const ok = color ? "\u001b[32m✓\u001b[39m" : "✓";
  const date = (time) =>
    `${relative(time, now)} ${dim(
      `(${new Date(time).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })})`,
    )}`;
  const rows = (pairs) => {
    const shown = pairs.filter(([, value]) => value !== undefined);
    const width = Math.max(...shown.map(([label]) => label.length));
    return shown.map(
      ([label, value]) => `  ${dim(label.padEnd(width))}  ${value}`,
    );
  };
  const details = (file, extra = [], after = []) =>
    rows([
      ["ID", bold(file.id)],
      ...extra,
      ["Expires", date(file.expiresAt)],
      ["SHA-256", dim(file.sha256)],
      ...after,
    ]);
  const headline = (verb, file) =>
    `${ok} ${verb} ${bold(clean(file.name))} ${dim(`(${size(file.size)})`)}`;

  switch (action) {
    case "upload":
      return [
        headline("Uploaded", result.file),
        ...details(
          result.file,
          [["Link", result.url && bold(clean(result.url))]],
          [["Get it", `files download ${result.file.id}`]],
        ),
        ...(result.url
          ? []
          : [dim(`  Private. Run files share ${result.file.id} for a link.`)]),
      ].join("\n");
    case "download":
      return [
        headline("Downloaded", result.file),
        ...details(result.file, [["Saved to", clean(result.output)]]),
      ].join("\n");
    case "share":
      return [
        `${ok} Anyone with this link can download the file:`,
        `  ${bold(clean(result.url))}`,
        dim(
          `  It works until the file expires, ${relative(result.expiresAt, now)}.`,
        ),
      ].join("\n");
    case "unshare":
      return `${ok} Removed every public link to this file.`;
    case "delete":
      return `${ok} Deleted.`;
    case "update":
      return result.updated
        ? `${ok} Updated files to build ${result.build}.`
        : `${ok} files is up to date (build ${result.build}).`;
    case "list": {
      if (!result.files.length) return "No files.";
      const lines = result.files.map((file) =>
        [
          file.id,
          size(file.size).padStart(10),
          relative(file.expiresAt, now).padEnd(14),
          file.public ? "public " : "       ",
          clean(file.name),
        ].join("  "),
      );
      const total = result.files.reduce((sum, file) => sum + file.size, 0);
      return [
        dim(
          [
            "ID".padEnd(36),
            "SIZE".padStart(10),
            "EXPIRES".padEnd(14),
            "       ",
            "NAME",
          ].join("  "),
        ),
        ...lines,
        dim(
          `${result.files.length} file${result.files.length === 1 ? "" : "s"}, ${size(total)}` +
            (result.nextCursor
              ? `. More: files list --cursor '${clean(result.nextCursor).replaceAll("'", "'\\''")}'`
              : ""),
        ),
      ].join("\n");
    }
    default: {
      // login, status and logout
      if (!result.authenticated)
        return result.server
          ? `Not logged in to ${clean(result.server)}. Run files login.`
          : "Not logged in. Run files login.";
      return [
        `${ok} Logged in to ${bold(clean(result.server))}`,
        dim(
          result.expiresAt
            ? `  Login expires ${relative(result.expiresAt, now)}.`
            : "  Using the FILES_TOKEN machine token.",
        ),
      ].join("\n");
    }
  }
}
