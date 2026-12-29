#!/usr/bin/env python3
"""Deterministic normalizer for Word (.docx) and Markdown SRS sources.

Outputs canonical layout:
  srs/
    INDEX.md
    manifest.json
    COMMENTS.md       (when Word review comments exist)
    assets/           (when embedded media exist)
    sections/*.md
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path


HEADING_RE = re.compile(r"^(#{1,6})\s+(.*\S)\s*$")
FENCE_RE = re.compile(r"^\s*(```|~~~)")
IMG_LINK_RE = re.compile(r"!\[([^\]]*)\]\(([^)]+)\)")
HTML_IMG_RE = re.compile(r'<img\b([^>]*?)\bsrc=["\']([^"\']+)["\']([^>]*)>', re.IGNORECASE)
HTML_TAG_RE = re.compile(
    r"</?(?:table|colgroup|col|thead|tbody|tr|th|td|p|br|span|div|strong|em|b|i|u|s|del|ins|img|ul|ol|li|sup|sub|blockquote|pre|code|a)\b[^>]*>",
    re.IGNORECASE,
)
IGNORED_FILES = {"readme.md", "readme-first.txt", "index.md"}
BOILERPLATE_LINES = (
    "singapore institute of technology",
    "software requirements specification",
)
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def strip_md_emphasis(text: str) -> str:
    cleaned = re.sub(r"[*_`]+", "", text).strip()
    return re.sub(r"\s+", " ", cleaned)


def slugify(text: str, max_len: int = 48) -> str:
    cleaned = strip_md_emphasis(text).lower()
    cleaned = re.sub(r"['’\"]+", "", cleaned)
    cleaned = re.sub(r"[^a-z0-9]+", "-", cleaned).strip("-")
    if not cleaned:
        return "section"
    return cleaned[:max_len].rstrip("-") or "section"


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def run_pandoc(docx_path: Path, media_dir: Path) -> str:
    pandoc = shutil.which("pandoc")
    if not pandoc:
        raise RuntimeError("pandoc is required to convert .docx files (install via `brew install pandoc`).")
    media_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        pandoc,
        str(docx_path),
        "-f",
        "docx",
        "-t",
        "gfm",
        "--wrap=none",
        f"--extract-media={media_dir}",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"pandoc failed for {docx_path}: {res.stderr.strip()}")
    return res.stdout


def inspect_docx_extras(docx_path: Path) -> dict:
    """Extract Word review comments, footnotes, and detect unconverted elements."""
    comments: list[dict] = []
    notes: list[str] = []
    warnings: list[str] = []

    with zipfile.ZipFile(docx_path) as z:
        names = set(z.namelist())
        media_exts = {Path(n).suffix.lower() for n in names if n.startswith("word/media/")}
        vector_exts = sorted(ext for ext in media_exts if ext in {".emf", ".wmf"})
        if vector_exts:
            warnings.append(
                f"{docx_path.name}: contains {', '.join(vector_exts)} vector images that may not render in web/AI viewers."
            )

        anchor_map: dict[str, str] = {}
        if "word/document.xml" in names:
            doc_bytes = z.read("word/document.xml")
            doc_text = doc_bytes.decode("utf-8", errors="ignore")
            txbx_count = doc_text.count("txbxContent")
            if txbx_count > 0:
                warnings.append(
                    f"{docx_path.name}: contains {txbx_count} Word text box/shape block(s) (txbxContent); verify diagram text manually."
                )
            del_count = doc_text.count("<w:del ")
            if del_count > 0:
                warnings.append(
                    f"{docx_path.name}: contains {del_count} unaccepted tracked deletion(s) (w:del)."
                )

            # Best-effort extraction of commented anchor text in document.xml
            try:
                doc_root = ET.fromstring(doc_bytes)
                active_ids: set[str] = set()
                buffers: dict[str, list[str]] = {}
                for elem in doc_root.iter():
                    tag = elem.tag
                    if tag == f"{{{W_NS}}}commentRangeStart":
                        cid = elem.attrib.get(f"{{{W_NS}}}id")
                        if cid:
                            active_ids.add(cid)
                            buffers.setdefault(cid, [])
                    elif tag == f"{{{W_NS}}}commentRangeEnd":
                        cid = elem.attrib.get(f"{{{W_NS}}}id")
                        if cid:
                            active_ids.discard(cid)
                    elif tag == f"{{{W_NS}}}t" and elem.text and active_ids:
                        for cid in active_ids:
                            buffers[cid].append(elem.text)
                for cid, chunks in buffers.items():
                    snippet = re.sub(r"\s+", " ", "".join(chunks)).strip()
                    if snippet:
                        anchor_map[cid] = snippet[:180] + ("..." if len(snippet) > 180 else "")
            except ET.ParseError:
                pass

        if "word/comments.xml" in names:
            try:
                c_root = ET.fromstring(z.read("word/comments.xml"))
                for c in c_root.findall(f".//{{{W_NS}}}comment"):
                    cid = c.attrib.get(f"{{{W_NS}}}id", "")
                    author = c.attrib.get(f"{{{W_NS}}}author", "Unknown")
                    date = c.attrib.get(f"{{{W_NS}}}date", "")
                    paras = []
                    for p in c.findall(f".//{{{W_NS}}}p"):
                        txt = "".join(t.text or "" for t in p.findall(f".//{{{W_NS}}}t")).strip()
                        if txt:
                            paras.append(txt)
                    body = "\n".join(paras).strip()
                    if body:
                        comments.append(
                            {
                                "id": cid,
                                "sourceFile": docx_path.name,
                                "author": author,
                                "date": date,
                                "anchor": anchor_map.get(cid, ""),
                                "text": body,
                            }
                        )
            except ET.ParseError:
                warnings.append(f"{docx_path.name}: failed to parse word/comments.xml.")

        for note_part, label in [("word/footnotes.xml", "Footnote"), ("word/endnotes.xml", "Endnote")]:
            if note_part not in names:
                continue
            try:
                n_root = ET.fromstring(z.read(note_part))
                tag_name = "footnote" if label == "Footnote" else "endnote"
                for item in n_root.findall(f".//{{{W_NS}}}{tag_name}"):
                    ntype = item.attrib.get(f"{{{W_NS}}}type", "")
                    if ntype in {"separator", "continuationSeparator"}:
                        continue
                    txt = re.sub(
                        r"\s+",
                        " ",
                        "".join(t.text or "" for t in item.findall(f".//{{{W_NS}}}t")),
                    ).strip()
                    if txt:
                        nid = item.attrib.get(f"{{{W_NS}}}id", "")
                        notes.append(f"[{label} {nid}] {txt}")
            except ET.ParseError:
                pass

    return {"comments": comments, "notes": notes, "warnings": warnings}


def rewrite_media_links(
    markdown: str,
    media_root: Path,
    assets_dir: Path,
    asset_prefix: str,
    source_dir: Path | None = None,
) -> tuple[str, list[str]]:
    assets_dir.mkdir(parents=True, exist_ok=True)
    copied: list[str] = []
    mapping: dict[str, str] = {}

    def register_asset(raw_target: str) -> str:
        clean_target = raw_target.strip().strip("<>").split()[0]
        if clean_target.startswith(("http://", "https://", "data:", "#")):
            return raw_target
        if clean_target in mapping:
            return mapping[clean_target]

        candidates = []
        if not re.fullmatch(r"images/[a-zA-Z0-9_.-]+\.png", clean_target):
            raise ValueError("Unsupported asset path: " + clean_target)
        if not Path(clean_target).is_absolute():
            candidates.append(media_root / clean_target)
            if source_dir is not None:
                candidates.append(source_dir / clean_target)

        src = next((c for c in candidates if c.exists() and c.is_file()), None)
        if src is None:
            return raw_target

        ext = src.suffix.lower() or ".bin"
        base_name = slugify(src.stem, max_len=36)
        dest_name = f"{asset_prefix}-{base_name}{ext}" if asset_prefix else f"{base_name}{ext}"
        dest = assets_dir / dest_name
        counter = 2
        while dest.exists() and dest.read_bytes() != src.read_bytes():
            dest_name = (
                f"{asset_prefix}-{base_name}-{counter}{ext}"
                if asset_prefix
                else f"{base_name}-{counter}{ext}"
            )
            dest = assets_dir / dest_name
            counter += 1
        if not dest.exists():
            shutil.copy2(src, dest)
        rel = f"../assets/{dest_name}"
        mapping[clean_target] = rel
        copied.append(dest_name)
        return rel

    def replace_md(match: re.Match[str]) -> str:
        alt, target = match.group(1), match.group(2)
        new_target = register_asset(target)
        return f"![{alt}]({new_target})"

    def replace_html(match: re.Match[str]) -> str:
        before, target, after = match.group(1), match.group(2), match.group(3)
        new_target = register_asset(target)
        return f'<img{before}src="{new_target}"{after}>'

    updated = IMG_LINK_RE.sub(replace_md, markdown)
    updated = HTML_IMG_RE.sub(replace_html, updated)
    return updated, sorted(set(copied))


def extract_cover_metadata(text: str) -> dict[str, str]:
    meta: dict[str, str] = {}
    plain = "\n".join(strip_md_emphasis(line) for line in text.splitlines())
    patterns = {
        "title": re.compile(r"^\s*(?:Project Name|Document Title)\s*:\s*(.+)$", re.IGNORECASE | re.MULTILINE),
        "version": re.compile(r"^\s*Version\s*:\s*([0-9A-Za-z._-]+)\s*$", re.IGNORECASE | re.MULTILINE),
        "updatedAt": re.compile(r"^\s*(?:Date Updated|Updated|Last Updated)\s*:\s*(.+)$", re.IGNORECASE | re.MULTILINE),
    }
    for key, pat in patterns.items():
        m = pat.search(plain)
        if m:
            meta[key] = m.group(1).strip()
    return meta


def extract_headings(markdown: str) -> list[str]:
    headings: list[str] = []
    in_fence = False
    for line in markdown.splitlines():
        if FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        m = HEADING_RE.match(line)
        if m:
            headings.append(f"{m.group(1)} {strip_md_emphasis(m.group(2))}")
    return headings


def split_at_level(markdown: str, target_level: int) -> tuple[str, list[tuple[str, str]]]:
    lines = markdown.splitlines()
    preamble_lines: list[str] = []
    sections: list[tuple[str, list[str]]] = []
    current_title: str | None = None
    current_lines: list[str] = []
    in_fence = False

    for line in lines:
        if FENCE_RE.match(line):
            in_fence = not in_fence
        if not in_fence:
            m = HEADING_RE.match(line)
            if m and len(m.group(1)) == target_level:
                if current_title is not None:
                    sections.append((current_title, current_lines))
                current_title = strip_md_emphasis(m.group(2))
                current_lines = [line]
                continue
        if current_title is None:
            preamble_lines.append(line)
        else:
            current_lines.append(line)

    if current_title is not None:
        sections.append((current_title, current_lines))

    preamble = "\n".join(preamble_lines).strip()
    rendered = [(title, "\n".join(body).strip() + "\n") for title, body in sections if body]
    return preamble, rendered


def split_recursively(
    title: str,
    markdown: str,
    current_level: int,
    max_section_bytes: int,
    ancestors: list[str],
    max_depth: int = 5,
) -> list[tuple[str, str, list[str]]]:
    if len(markdown.encode("utf-8")) <= max_section_bytes or current_level >= max_depth:
        return [(title, markdown, list(ancestors))]

    lines = markdown.splitlines()
    first_heading_line = lines[0] if lines and HEADING_RE.match(lines[0]) else ""
    body_without_root = "\n".join(lines[1:]).strip() if first_heading_line else markdown

    for next_level in range(current_level + 1, max_depth + 1):
        preamble, children = split_at_level(body_without_root, next_level)
        if len(children) >= 2:
            results: list[tuple[str, str, list[str]]] = []
            next_ancestors = [*ancestors, title]
            if preamble:
                intro_body = f"{first_heading_line}\n\n{preamble}\n" if first_heading_line else f"{preamble}\n"
                results.append((f"{title} — Overview", intro_body, list(ancestors)))
            for child_title, child_body in children:
                results.extend(
                    split_recursively(
                        child_title,
                        child_body,
                        next_level,
                        max_section_bytes,
                        next_ancestors,
                        max_depth=max_depth,
                    )
                )
            return results

    return [(title, markdown, list(ancestors))]


def split_markdown_by_heading(
    markdown: str,
    split_level: int | None = None,
    max_section_bytes: int = 40 * 1024,
) -> tuple[str, list[tuple[str, str, list[str]]]]:
    heading_levels: list[int] = []
    in_fence = False
    for line in markdown.splitlines():
        if FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        m = HEADING_RE.match(line)
        if m:
            heading_levels.append(len(m.group(1)))

    if not heading_levels:
        return "", [("Document", markdown.strip() + "\n", [])]

    if split_level is None:
        h1_count = sum(1 for lvl in heading_levels if lvl == 1)
        h2_count = sum(1 for lvl in heading_levels if lvl == 2)
        if h1_count >= 2:
            target_level = 1
        elif h2_count >= 2:
            target_level = 2
        else:
            target_level = min(heading_levels)
    else:
        target_level = split_level

    preamble, top_sections = split_at_level(markdown, target_level)
    if not top_sections:
        return "", [("Document", markdown.strip() + "\n", [])]

    expanded: list[tuple[str, str, list[str]]] = []
    for sec_title, sec_body in top_sections:
        expanded.extend(split_recursively(sec_title, sec_body, target_level, max_section_bytes, []))
    return preamble, expanded


def choose_doc_title(markdown: str, fallback: str) -> str:
    for heading in extract_headings(markdown):
        text = heading.lstrip("# ").strip()
        if any(b in text.lower() for b in BOILERPLATE_LINES):
            continue
        return text
    return fallback


def first_summary_line(markdown: str) -> str:
    table_purpose = re.search(
        r"^\|\s*\*{0,2}Document Purpose\*{0,2}\s*\|\s*(.+?)\s*\|",
        markdown,
        re.IGNORECASE | re.MULTILINE,
    )
    if table_purpose:
        line = strip_md_emphasis(table_purpose.group(1))
        return line[:137].rstrip() + "..." if len(line) > 140 else line

    purpose_line = re.search(
        r"^\s*\*{0,2}(?:Purpose|Overview|Description)\s*:\*{0,2}\s*(.+)$",
        markdown,
        re.IGNORECASE | re.MULTILINE,
    )
    if purpose_line:
        line = strip_md_emphasis(purpose_line.group(1))
        return line[:137].rstrip() + "..." if len(line) > 140 else line

    in_fence = False
    for raw in markdown.splitlines():
        line = strip_md_emphasis(raw)
        if FENCE_RE.match(raw):
            in_fence = not in_fence
            continue
        if (
            in_fence
            or not line
            or raw.strip().startswith((">", "#", "|", "![", "<table", "<colgroup", "<col", "<thead", "<tbody", "<tr", "<th", "<td", "</", "<img", "---"))
            or any(b in line.lower() for b in BOILERPLATE_LINES)
        ):
            continue
        if re.match(r"^[-*+]\s+", line):
            line = re.sub(r"^[-*+]\s+", "", line)
        return line[:137].rstrip() + "..." if len(line) > 140 else line
    return "TODO: add summary"


def collect_folder_sources(folder: Path) -> list[Path]:
    all_files = [
        p
        for p in sorted(folder.rglob("*"), key=lambda path: path.relative_to(folder).as_posix())
        if p.is_file()
        and not p.name.startswith("~$")
        and not any(part.startswith(".") for part in p.relative_to(folder).parts)
        and p.name.lower() not in IGNORED_FILES
    ]
    docx_files = [p for p in all_files if p.suffix.lower() == ".docx"]
    md_files = [p for p in all_files if p.suffix.lower() in {".md", ".markdown"}]
    return docx_files if docx_files else md_files


def normalize_srs(
    input_path: Path,
    output_dir: Path,
    project: str,
    title_override: str | None = None,
    version_override: str | None = None,
    updated_override: str | None = None,
    split_level: int | None = None,
    max_section_kb: int = 40,
    clean: bool = False,
) -> dict:
    if not input_path.exists():
        raise FileNotFoundError(f"Input path does not exist: {input_path}")

    sections_dir = output_dir / "sections"
    assets_dir = output_dir / "assets"
    comments_path = output_dir / "COMMENTS.md"
    if clean:
        shutil.rmtree(sections_dir, ignore_errors=True)
        shutil.rmtree(assets_dir, ignore_errors=True)
        if comments_path.exists():
            comments_path.unlink()
    sections_dir.mkdir(parents=True, exist_ok=True)
    assets_dir.mkdir(parents=True, exist_ok=True)

    max_section_bytes = max_section_kb * 1024
    section_records: list[dict] = []
    warnings: list[str] = []
    source_files: list[str] = []
    all_comments: list[dict] = []
    all_notes: list[str] = []
    preamble_block = ""
    detected_meta: dict[str, str] = {}

    with tempfile.TemporaryDirectory(prefix="srs-norm-") as tmp:
        tmp_root = Path(tmp)
        raw_sections: list[tuple[str, str, str, list[str]]] = []

        if input_path.is_file():
            source_files = [input_path.name]
            source_type = f"single-{input_path.suffix.lstrip('.').lower()}"
            media_dir = tmp_root / "media"
            if input_path.suffix.lower() == ".docx":
                raw_md = run_pandoc(input_path, media_dir)
                extras = inspect_docx_extras(input_path)
                all_comments.extend(extras["comments"])
                all_notes.extend(extras["notes"])
                warnings.extend(extras["warnings"])
            elif input_path.suffix.lower() in {".md", ".markdown"}:
                raw_md = input_path.read_text(encoding="utf-8")
            else:
                raise ValueError(f"Unsupported input file extension: {input_path.suffix}")

            rewritten, _ = rewrite_media_links(
                raw_md,
                media_root=media_dir,
                assets_dir=assets_dir,
                asset_prefix="",
                source_dir=input_path.parent,
            )
            preamble_block, split_parts = split_markdown_by_heading(
                rewritten,
                split_level=split_level,
                max_section_bytes=max_section_bytes,
            )
            detected_meta = extract_cover_metadata(preamble_block or rewritten[:4000])
            for sec_title, sec_body, ancestors in split_parts:
                if ancestors:
                    breadcrumb = " › ".join(ancestors)
                    sec_body = f"> **Parent section:** {breadcrumb}\n\n{sec_body}"
                raw_sections.append((sec_title, sec_body, input_path.name, ancestors))
        else:
            sources = collect_folder_sources(input_path)
            if not sources:
                raise RuntimeError(f"No .docx or .md source files found in {input_path}")
            source_type = f"multi-{sources[0].suffix.lstrip('.').lower()}"
            source_files = [p.name for p in sources]
            for idx, src_file in enumerate(sources, start=1):
                media_dir = tmp_root / f"media-{idx}"
                if src_file.suffix.lower() == ".docx":
                    raw_md = run_pandoc(src_file, media_dir)
                    extras = inspect_docx_extras(src_file)
                    all_comments.extend(extras["comments"])
                    all_notes.extend(extras["notes"])
                    warnings.extend(extras["warnings"])
                else:
                    raw_md = src_file.read_text(encoding="utf-8")
                rewritten, _ = rewrite_media_links(
                    raw_md,
                    media_root=media_dir,
                    assets_dir=assets_dir,
                    asset_prefix=f"{idx:02d}-{slugify(src_file.stem, 20)}",
                    source_dir=src_file.parent,
                )
                if idx == 1:
                    detected_meta = extract_cover_metadata(rewritten[:4000])
                sec_title = choose_doc_title(rewritten, fallback=src_file.stem)
                raw_sections.append((sec_title, rewritten.strip() + "\n", src_file.name, []))

        used_filenames: set[str] = set()
        for idx, (sec_title, sec_body, src_name, ancestors) in enumerate(raw_sections, start=1):
            base_slug = slugify(sec_title)
            filename = f"{idx:02d}-{base_slug}.md"
            while filename in used_filenames:
                filename = f"{idx:02d}-{base_slug}-{len(used_filenames) + 1}.md"
            used_filenames.add(filename)

            out_file = sections_dir / filename
            out_file.write_text(sec_body, encoding="utf-8")

            byte_size = len(sec_body.encode("utf-8"))
            if byte_size > max_section_bytes:
                warnings.append(
                    f"sections/{filename} is {byte_size / 1024:.1f} KB (> {max_section_kb} KB); no deeper subheadings to split."
                )

            section_records.append(
                {
                    "index": idx,
                    "id": filename[:-3],
                    "title": sec_title,
                    "ancestors": ancestors,
                    "file": f"sections/{filename}",
                    "sourceFile": src_name,
                    "headings": extract_headings(sec_body),
                    "wordCount": len(sec_body.split()),
                    "lineCount": len(sec_body.splitlines()),
                    "bytes": byte_size,
                    "sha256": sha256_text(sec_body),
                    "summary": first_summary_line(sec_body),
                }
            )

    if not any(assets_dir.iterdir()):
        assets_dir.rmdir()

    if all_comments or all_notes:
        comment_lines = [f"# Review Comments & Notes ({project.upper()})", ""]
        if all_comments:
            comment_lines.extend(["## Word Review Comments", ""])
            for c in all_comments:
                comment_lines.append(f"### Comment #{c['id']} — {c['author']} ({c['date']})")
                if c["anchor"]:
                    comment_lines.append(f"- **Anchored text:** `{c['anchor']}`")
                comment_lines.append(f"- **Source:** `{c['sourceFile']}`")
                comment_lines.extend(["", c["text"], ""])
        if all_notes:
            comment_lines.extend(["## Footnotes & Endnotes", ""])
            for n in all_notes:
                comment_lines.append(f"- {n}")
        comments_path.write_text("\n".join(comment_lines).rstrip() + "\n", encoding="utf-8")

    doc_title = title_override or detected_meta.get("title") or f"{project.upper()} Software Requirements Specification"
    doc_version = version_override or detected_meta.get("version") or "unknown"
    doc_updated = updated_override or detected_meta.get("updatedAt") or "unknown"
    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    manifest = {
        "schemaVersion": 1,
        "project": project,
        "title": doc_title,
        "version": doc_version,
        "updatedAt": doc_updated,
        "sourceType": source_type,
        "sourceFiles": source_files,
        "generatedAt": generated_at,
        "commentsFile": "COMMENTS.md" if comments_path.exists() else None,
        "commentsCount": len(all_comments),
        "warnings": warnings,
        "sections": section_records,
    }
    (output_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    index_lines = [
        f"# {doc_title}",
        "",
        f"- **Project:** `{project}`",
        f"- **Version:** `{doc_version}`",
        f"- **Date Updated:** {doc_updated}",
        f"- **Source Type:** `{source_type}` ({len(source_files)} file(s))",
        f"- **Normalized At:** {generated_at}",
    ]
    if comments_path.exists():
        index_lines.append(
            f"- **Review Comments:** [{comments_path.name}]({comments_path.name}) ({len(all_comments)} comment(s))"
        )
    index_lines.append("")

    if preamble_block:
        index_lines.extend(["## Cover & Revision History", "", preamble_block, ""])

    index_lines.extend(
        [
            "## Sections",
            "",
            "| # | Section | File | Words | Summary |",
            "| :---: | :--- | :--- | ---: | :--- |",
        ]
    )
    for rec in section_records:
        safe_title = rec["title"].replace("|", "\\|")
        safe_summary = rec["summary"].replace("|", "\\|")
        index_lines.append(
            f"| {rec['index']} | {safe_title} | [{rec['file']}]({rec['file']}) | {rec['wordCount']} | {safe_summary} |"
        )

    if warnings:
        index_lines.extend(["", "## Warnings", ""])
        for w in warnings:
            index_lines.append(f"- {w}")

    (output_dir / "INDEX.md").write_text("\n".join(index_lines) + "\n", encoding="utf-8")

    audit = verify_srs(input_path=input_path, output_dir=output_dir)
    manifest["audit"] = audit
    (output_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    if not audit["passed"]:
        raise RuntimeError(f"SRS verification failed: {'; '.join(audit['errors'])}")
    return manifest


def _compact_alnum(text: str) -> str:
    plain = html.unescape(HTML_TAG_RE.sub(" ", text))
    return re.sub(r"[^a-z0-9]+", "", plain.lower())


def verify_srs(input_path: Path, output_dir: Path) -> dict:
    """End-to-end verification that normalized srs/ dropped no text, assets, or comments."""
    errors: list[str] = []
    index_path = output_dir / "INDEX.md"
    manifest_path = output_dir / "manifest.json"
    if not index_path.exists() or not manifest_path.exists():
        return {
            "passed": False,
            "verifiedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "errors": ["Missing INDEX.md or manifest.json."],
        }

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    index_text = index_path.read_text(encoding="utf-8")
    sections = manifest.get("sections", [])
    referenced_assets: set[str] = set()
    broken_assets: list[str] = []
    combined_sections: list[str] = []

    for sec in sections:
        sec_path = output_dir / sec["file"]
        if not sec_path.exists():
            errors.append(f"Missing section file: {sec['file']}")
            continue
        content = sec_path.read_text(encoding="utf-8")
        if sha256_text(content) != sec.get("sha256"):
            errors.append(f"SHA-256 mismatch in {sec['file']}")
        if sec["file"] not in index_text:
            errors.append(f"Section not linked in INDEX.md: {sec['file']}")
        combined_sections.append(content)

        for m in IMG_LINK_RE.finditer(content):
            target = m.group(2).strip()
            if target.startswith("../assets/"):
                name = target[len("../assets/"):]
                referenced_assets.add(name)
                ap = output_dir / "assets" / name
                if not ap.exists() or ap.stat().st_size == 0:
                    broken_assets.append(f"{sec['file']} -> {target}")
        for m in HTML_IMG_RE.finditer(content):
            target = m.group(2).strip()
            if target.startswith("../assets/"):
                name = target[len("../assets/"):]
                referenced_assets.add(name)
                ap = output_dir / "assets" / name
                if not ap.exists() or ap.stat().st_size == 0:
                    broken_assets.append(f"{sec['file']} -> {target}")

    if broken_assets:
        errors.append(f"Broken/empty asset references: {broken_assets[:5]}")

    assets_dir = output_dir / "assets"
    orphaned_assets: list[str] = []
    if assets_dir.exists():
        disk_assets = {p.name for p in assets_dir.iterdir() if p.is_file()}
        orphaned_assets = sorted(disk_assets - referenced_assets)
        if orphaned_assets:
            errors.append(f"Orphaned asset files in assets/: {orphaned_assets[:5]}")

    # Check source completeness
    source_type = manifest.get("sourceType", "")
    missing_lines_count = 0
    xml_missing_paragraphs = 0
    expected_comments = 0

    if source_type == "multi-md" and input_path.is_dir():
        sources = collect_folder_sources(input_path)
        if len(sources) != len(sections):
            errors.append(f"Source file count ({len(sources)}) != sections ({len(sections)})")
        by_source = {s["sourceFile"]: s for s in sections}

        def _mask_asset_targets(text: str, only_rewritten: bool = False) -> str:
            def _sub_md(m: re.Match[str]) -> str:
                alt, target = m.group(1), m.group(2).strip()
                if target.startswith(("http://", "https://", "data:", "#")):
                    return m.group(0)
                if only_rewritten and not target.startswith("../assets/"):
                    return m.group(0)
                return f"![{alt}](<ASSET>)"

            def _sub_html(m: re.Match[str]) -> str:
                before, target, after = m.group(1), m.group(2).strip(), m.group(3)
                if target.startswith(("http://", "https://", "data:", "#")):
                    return m.group(0)
                if only_rewritten and not target.startswith("../assets/"):
                    return m.group(0)
                return f'<img{before}src="<ASSET>"{after}>'

            return HTML_IMG_RE.sub(_sub_html, IMG_LINK_RE.sub(_sub_md, text))

        for src in sources:
            sec = by_source.get(src.name)
            if not sec:
                errors.append(f"Missing section for source file {src.name}")
                continue
            src_body = src.read_text(encoding="utf-8").strip() + "\n"
            out_body = (output_dir / sec["file"]).read_text(encoding="utf-8")
            if _mask_asset_targets(src_body, only_rewritten=False) != _mask_asset_targets(out_body, only_rewritten=True):
                errors.append(f"Content mismatch between {src.name} and {sec['file']}")
    else:
        source_list = [input_path] if input_path.is_file() else collect_folder_sources(input_path)
        raw_parts: list[str] = []
        with tempfile.TemporaryDirectory(prefix="srs-verify-") as tmp:
            tmp_root = Path(tmp)
            for idx, src in enumerate(source_list):
                if src.suffix.lower() == ".docx":
                    raw_parts.append(run_pandoc(src, tmp_root / f"m-{idx}"))
                    extras = inspect_docx_extras(src)
                    expected_comments += len(extras["comments"])
                else:
                    raw_parts.append(src.read_text(encoding="utf-8"))

        raw_all = "\n".join(raw_parts)
        raw_non_img = [
            l.strip()
            for l in raw_all.splitlines()
            if l.strip() and "<img " not in l and not IMG_LINK_RE.fullmatch(l.strip())
        ]
        cover_part = ""
        if "## Cover & Revision History" in index_text:
            cover_part = index_text.split("## Cover & Revision History", 1)[1].split("## Sections", 1)[0]
        norm_all = cover_part + "\n" + "\n".join(combined_sections)
        norm_non_img = [
            l.strip()
            for l in norm_all.splitlines()
            if l.strip()
            and "<img " not in l
            and not IMG_LINK_RE.fullmatch(l.strip())
            and not l.strip().startswith("> **Parent section:**")
        ]
        dropped = Counter(raw_non_img) - Counter(norm_non_img)
        all_ancestors = {strip_md_emphasis(a) for s in sections for a in s.get("ancestors", [])}
        real_drops = []
        for line in dropped:
            m = HEADING_RE.match(line)
            if m and strip_md_emphasis(m.group(2)) in all_ancestors:
                continue
            real_drops.append(line)
        missing_lines_count = len(real_drops)
        if real_drops:
            errors.append(f"Dropped {len(real_drops)} source line(s): {real_drops[:3]}")

        # Verify raw Word XML paragraph text coverage against normalized output
        norm_compact = _compact_alnum(norm_all)
        for src in source_list:
            if src.suffix.lower() != ".docx":
                continue
            with zipfile.ZipFile(src) as z:
                if "word/document.xml" not in z.namelist():
                    continue
                doc_root = ET.fromstring(z.read("word/document.xml"))
                for p in doc_root.findall(f".//{{{W_NS}}}p"):
                    txt = "".join(e.text for e in p.iter() if e.tag == f"{{{W_NS}}}t" and e.text)
                    comp = _compact_alnum(txt)
                    if len(comp) >= 8 and comp not in norm_compact:
                        xml_missing_paragraphs += 1
        if xml_missing_paragraphs:
            errors.append(f"{xml_missing_paragraphs} Word XML paragraph(s) missing from normalized text.")

    comments_path = output_dir / "COMMENTS.md"
    if expected_comments > 0:
        if not comments_path.exists():
            errors.append(f"Expected COMMENTS.md with {expected_comments} comment(s), file missing.")
        else:
            c_txt = comments_path.read_text(encoding="utf-8")
            found_headers = len(re.findall(r"^### Comment #", c_txt, re.MULTILINE))
            if found_headers != expected_comments:
                errors.append(f"COMMENTS.md has {found_headers} comment(s), expected {expected_comments}.")

    return {
        "passed": len(errors) == 0,
        "verifiedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sectionsVerified": len(sections),
        "assetRefsVerified": len(referenced_assets),
        "brokenAssets": len(broken_assets),
        "orphanedAssets": len(orphaned_assets),
        "commentsVerified": expected_comments,
        "missingLines": missing_lines_count,
        "xmlMissingParagraphs": xml_missing_paragraphs,
        "errors": errors,
    }


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Normalize .docx or .md SRS sources into INDEX.md + manifest.json + assets/ + sections/."
    )
    parser.add_argument("--input", required=True, help="Path to a .docx/.md file or directory of SRS files")
    parser.add_argument("--output", required=True, help="Target srs/ output directory")
    parser.add_argument("--project", required=True, help="Project identifier (e.g. sap, scb)")
    parser.add_argument("--title", help="Override document title")
    parser.add_argument("--version", help="Override SRS version")
    parser.add_argument("--updated", help="Override SRS updated date")
    parser.add_argument(
        "--split-level",
        type=int,
        choices=[1, 2, 3],
        default=None,
        help="Heading level to split single-file inputs on (default: auto-detect H1 or H2)",
    )
    parser.add_argument(
        "--max-section-kb",
        type=int,
        default=40,
        help="Auto-split or warn if a section exceeds this size in KB (default: 40)",
    )
    parser.add_argument("--clean", action="store_true", help="Remove existing sections/ and assets/ before writing")
    parser.add_argument("--verify-only", action="store_true", help="Run E2E completeness audit without rewriting files")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    input_path = Path(args.input).expanduser().resolve()
    output_dir = Path(args.output).expanduser().resolve()
    if args.verify_only:
        audit = verify_srs(input_path=input_path, output_dir=output_dir)
        print(json.dumps(audit, ensure_ascii=False, indent=2))
        return 0 if audit["passed"] else 1

    manifest = normalize_srs(
        input_path=input_path,
        output_dir=output_dir,
        project=args.project,
        title_override=args.title,
        version_override=args.version,
        updated_override=args.updated,
        split_level=args.split_level,
        max_section_kb=args.max_section_kb,
        clean=args.clean,
    )
    print(
        json.dumps(
            {
                "project": manifest["project"],
                "version": manifest["version"],
                "sections": len(manifest["sections"]),
                "comments": manifest["commentsCount"],
                "warnings": manifest["warnings"],
                "audit": manifest["audit"],
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
