// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_smart_copy_format.h"

#include <algorithm>
#include <optional>
#include <set>
#include <utility>

#include "base/json/json_reader.h"
#include "base/json/string_escape.h"
#include "base/strings/escape.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/strcat.h"
#include "base/values.h"

namespace aux::smart_copy {
namespace {

constexpr std::string_view kNoBreakSpace = "\xC2\xA0";

// `text` as lines without line-ending differences, no-break spaces or
// trailing spaces.
std::vector<std::string> Lines(std::string_view text) {
  std::string normalized(text);
  base::ReplaceSubstringsAfterOffset(&normalized, 0, "\r\n", "\n");
  base::ReplaceChars(normalized, "\r", "\n", &normalized);
  base::ReplaceSubstringsAfterOffset(&normalized, 0, kNoBreakSpace, " ");
  std::vector<std::string> lines = base::SplitString(
      normalized, "\n", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);
  for (std::string& line : lines) {
    base::TrimWhitespaceASCII(line, base::TRIM_TRAILING, &line);
  }
  return lines;
}

// `lines` without the blank lines before and after them.
std::vector<std::string> Trimmed(std::vector<std::string> lines) {
  auto blank = [](const std::string& line) { return line.empty(); };
  lines.erase(lines.begin(), std::ranges::find_if_not(lines, blank));
  while (!lines.empty() && lines.back().empty()) lines.pop_back();
  return lines;
}

bool TakePrefix(std::string_view& text, std::string_view prefix) {
  if (!text.starts_with(prefix)) return false;
  text.remove_prefix(prefix.size());
  return true;
}

// A line typed at a prompt, and which kind of prompt.
enum class Prompt { kNone, kShell, kPython };
struct Typed {
  Prompt prompt = Prompt::kNone;
  std::string_view command;
};

// Takes `prompt` from the start of `line`: the prompt alone, or followed by a
// space and the command.
bool TakePrompt(std::string_view& line, std::string_view prompt) {
  if (line == prompt) {
    line = {};
    return true;
  }
  if (!line.starts_with(prompt) || line.size() <= prompt.size() ||
      line[prompt.size()] != ' ')
    return false;
  line.remove_prefix(prompt.size() + 1);
  return true;
}

Typed ParsePrompt(std::string_view line) {
  // POSIX shells, zsh's ❯ themes and PowerShell. A line closed by another `$`
  // is TeX math (`$ x^2 $`), not a command.
  for (std::string_view prompt : {"$", "\xE2\x9D\xAF", "PS>"}) {
    std::string_view command = line;
    if (TakePrompt(command, prompt) &&
        !(prompt == "$" && command.ends_with('$')))
      return {Prompt::kShell, command};
  }
  // PowerShell's prompt with its location: PS C:\Users\me>
  if (line.starts_with("PS ")) {
    const size_t end = line.find("> ");
    if (end != std::string_view::npos && line.find(' ', 3) >= end)
      return {Prompt::kShell, line.substr(end + 2)};
  }
  // Python's REPL and IPython's In [12]:
  if (TakePrompt(line, ">>>")) return {Prompt::kPython, line};
  std::string_view rest = line;
  if (TakePrefix(rest, "In [")) {
    const size_t close = rest.find("]:");
    if (close != std::string_view::npos && close > 0 &&
        std::ranges::all_of(rest.substr(0, close), base::IsAsciiDigit<char>)) {
      rest.remove_prefix(close + 2);
      TakePrefix(rest, " ");
      return {Prompt::kPython, rest};
    }
  }
  return {};
}

// A Python statement's next line: `... ` or IPython's `   ...: `.
std::optional<std::string_view> PythonContinuation(std::string_view line) {
  if (line == "...") return std::string_view();
  if (TakePrefix(line, "... ")) return line;
  std::string_view rest = base::TrimWhitespaceASCII(line, base::TRIM_LEADING);
  if (TakePrefix(rest, "...:")) {
    TakePrefix(rest, " ");
    return rest;
  }
  return std::nullopt;
}

std::string MarkdownCell(std::string_view text) {
  std::string cell(base::TrimWhitespaceASCII(text, base::TRIM_ALL));
  base::ReplaceSubstringsAfterOffset(&cell, 0, "\r\n", "\n");
  base::ReplaceSubstringsAfterOffset(&cell, 0, "|", "\\|");
  base::ReplaceSubstringsAfterOffset(&cell, 0, "\n", "<br>");
  return cell;
}

std::string CsvField(std::string_view text) {
  const bool quote =
      text.find_first_of(",\"\n\r") != std::string_view::npos ||
      (!text.empty() && (base::IsAsciiWhitespace(text.front()) ||
                         base::IsAsciiWhitespace(text.back())));
  if (!quote) return std::string(text);
  std::string field(text);
  base::ReplaceSubstringsAfterOffset(&field, 0, "\"", "\"\"");
  return base::StrCat({"\"", field, "\""});
}

std::string JsonString(std::string_view text) {
  std::string out;
  base::EscapeJSONString(text, /*put_in_quotes=*/true, &out);
  return out;
}

size_t ColumnCount(const Table& table) {
  size_t columns = 0;
  for (const auto& row : table.rows) columns = std::max(columns, row.size());
  return columns;
}

std::vector<std::string> Row(const Table& table, size_t index, size_t columns) {
  std::vector<std::string> row = table.rows[index];
  row.resize(columns);
  return row;
}

// One name per column from the heading rows: a heading that spans the
// columns under it ("Population" over "2010" and "2020") leads each of their
// names, and one that spans the heading rows counts once.
std::vector<std::string> HeadingNames(const Table& table, size_t columns) {
  std::vector<std::string> names;
  for (size_t column = 0; column < columns; ++column) {
    std::vector<std::string_view> parts;
    for (size_t row = 0; row < table.header_rows && row < table.rows.size();
         ++row) {
      const auto& cells = table.rows[row];
      const std::string_view text =
          column < cells.size()
              ? base::TrimWhitespaceASCII(cells[column], base::TRIM_ALL)
              : std::string_view();
      if (!text.empty() && (parts.empty() || parts.back() != text))
        parts.push_back(text);
    }
    std::string name = base::JoinString(parts, " ");
    base::ReplaceChars(name, "\n", " ", &name);
    names.push_back(std::move(name));
  }
  return names;
}

std::string MarkdownRow(const std::vector<std::string>& cells) {
  std::vector<std::string> escaped;
  for (const std::string& cell : cells) escaped.push_back(MarkdownCell(cell));
  return base::StrCat({"| ", base::JoinString(escaped, " | "), " |"});
}

std::string TableToMarkdown(const Table& table) {
  const size_t columns = ColumnCount(table);
  if (!columns) return std::string();
  // Markdown needs one heading row: the merged headings, or the first row.
  const bool has_headings = table.header_rows > 0;
  const std::vector<std::string> heading =
      has_headings ? HeadingNames(table, columns) : Row(table, 0, columns);
  std::vector<std::string> lines = {
      MarkdownRow(heading),
      base::StrCat({"|", base::JoinString(std::vector<std::string_view>(
                                              columns, " --- "),
                                          "|"),
                    "|"})};
  for (size_t row = has_headings ? table.header_rows : 1;
       row < table.rows.size(); ++row) {
    lines.push_back(MarkdownRow(Row(table, row, columns)));
  }
  return base::JoinString(lines, "\n");
}

std::string TableToCsv(const Table& table) {
  const size_t columns = ColumnCount(table);
  std::vector<std::string> lines;
  for (size_t row = 0; row < table.rows.size(); ++row) {
    std::vector<std::string> fields;
    for (const std::string& cell : Row(table, row, columns))
      fields.push_back(CsvField(cell));
    lines.push_back(base::JoinString(fields, ","));
  }
  return base::JoinString(lines, "\n");
}

std::string TableToJson(const Table& table) {
  const size_t columns = ColumnCount(table);
  std::vector<std::string> items;
  if (!table.header_rows) {
    for (size_t row = 0; row < table.rows.size(); ++row) {
      std::vector<std::string> values;
      for (const std::string& cell : Row(table, row, columns))
        values.push_back(JsonString(cell));
      items.push_back(
          base::StrCat({"  [", base::JoinString(values, ", "), "]"}));
    }
  } else {
    // Keys as the headings read; a blank heading takes its column's number,
    // and a repeated one its count, so every column keeps its own key.
    std::vector<std::string> keys = HeadingNames(table, columns);
    std::set<std::string> taken;
    for (size_t column = 0; column < columns; ++column) {
      std::string& key = keys[column];
      if (key.empty())
        key = base::StrCat({"Column ", base::NumberToString(column + 1)});
      const std::string base_key = key;
      for (int count = 2; !taken.insert(key).second; ++count)
        key = base::StrCat({base_key, " ", base::NumberToString(count)});
    }
    for (size_t row = table.header_rows; row < table.rows.size(); ++row) {
      const std::vector<std::string> cells = Row(table, row, columns);
      std::vector<std::string> members;
      for (size_t column = 0; column < columns; ++column) {
        members.push_back(base::StrCat(
            {"    ", JsonString(keys[column]), ": ", JsonString(cells[column])}));
      }
      items.push_back(base::StrCat(
          {"  {\n", base::JoinString(members, ",\n"), "\n  }"}));
    }
  }
  if (items.empty()) return "[]";
  return base::StrCat({"[\n", base::JoinString(items, ",\n"), "\n]"});
}

// The link as a Markdown destination: parentheses and spaces escaped, so the
// link ends where it should in every Markdown reader.
std::string MarkdownDestination(const GURL& link) {
  std::string spec = link.spec();
  base::ReplaceSubstringsAfterOffset(&spec, 0, "(", "%28");
  base::ReplaceSubstringsAfterOffset(&spec, 0, ")", "%29");
  base::ReplaceSubstringsAfterOffset(&spec, 0, " ", "%20");
  return spec;
}

std::string MarkdownLinkText(std::string_view title) {
  std::string text(base::CollapseWhitespaceASCII(title, true));
  base::ReplaceSubstringsAfterOffset(&text, 0, "\\", "\\\\");
  base::ReplaceSubstringsAfterOffset(&text, 0, "[", "\\[");
  base::ReplaceSubstringsAfterOffset(&text, 0, "]", "\\]");
  return text;
}

}  // namespace

Table::Table() = default;
Table::Table(const Table&) = default;
Table& Table::operator=(const Table&) = default;
Table::~Table() = default;

PageCopy::PageCopy() = default;
PageCopy::PageCopy(PageCopy&&) = default;
PageCopy& PageCopy::operator=(PageCopy&&) = default;
PageCopy::~PageCopy() = default;

std::string FormatTable(const Table& table, TableFormat format) {
  switch (format) {
    case TableFormat::kMarkdown:
      return TableToMarkdown(table);
    case TableFormat::kCsv:
      return TableToCsv(table);
    case TableFormat::kJson:
      return TableToJson(table);
  }
}

std::string CleanCode(std::string_view code) {
  const std::vector<std::string> lines = Lines(code);
  // A session starts at a prompt and has more than one, so the lines after
  // each are what its command printed. One prompt-looking line, or text before
  // the first, may sit in code that goes with it (`$ npm i foo` then the
  // `require`), so then only the prompts come off and every line stays.
  size_t prompts = 0;
  bool session = true;
  for (const std::string& line : lines) {
    if (ParsePrompt(line).prompt != Prompt::kNone) {
      ++prompts;
    } else if (!line.empty() && !prompts) {
      session = false;
    }
  }
  session = session && prompts > 1;

  // What was typed, without its prompts; in a session, without its output.
  std::vector<std::string> typed;
  Prompt last = Prompt::kNone;
  bool continues = false;
  for (const std::string& line : lines) {
    const Typed parsed = ParsePrompt(line);
    if (parsed.prompt != Prompt::kNone) {
      last = parsed.prompt;
      continues = last == Prompt::kShell && parsed.command.ends_with('\\');
      // An empty prompt in a session typed nothing; elsewhere it may be code.
      if (!parsed.command.empty()) {
        typed.emplace_back(parsed.command);
      } else if (!session) {
        typed.push_back(line);
      }
      continue;
    }
    if (last == Prompt::kPython) {
      if (std::optional<std::string_view> next = PythonContinuation(line)) {
        // A bare `...` only ends the statement at the prompt.
        if (!next->empty()) typed.emplace_back(*next);
        continue;
      }
    } else if (continues) {
      typed.push_back(line);
      continues = line.ends_with('\\');
      continue;
    }
    last = Prompt::kNone;
    continues = false;
    if (!session) typed.push_back(line);
  }
  return base::JoinString(Trimmed(std::move(typed)), "\n");
}

Quote QuoteWithLink(std::string_view text,
                    std::string_view title,
                    const GURL& link) {
  // Paragraphs of lines, one blank line between paragraphs.
  std::vector<std::vector<std::string>> paragraphs(1);
  for (std::string& line : Trimmed(Lines(text))) {
    base::TrimWhitespaceASCII(line, base::TRIM_LEADING, &line);
    if (line.empty()) {
      if (!paragraphs.back().empty()) paragraphs.emplace_back();
    } else {
      paragraphs.back().push_back(std::move(line));
    }
  }
  if (paragraphs.back().empty()) paragraphs.pop_back();

  const std::string spec = link.spec();
  const std::string_view shown_title =
      base::TrimWhitespaceASCII(title, base::TRIM_ALL);

  std::vector<std::string> quoted;
  std::vector<std::string> html_paragraphs;
  for (const auto& paragraph : paragraphs) {
    if (!quoted.empty()) quoted.push_back(">");
    std::vector<std::string> escaped;
    for (const std::string& line : paragraph) {
      quoted.push_back(base::StrCat({"> ", line}));
      escaped.push_back(base::EscapeForHTML(line));
    }
    html_paragraphs.push_back(
        base::StrCat({"<p>", base::JoinString(escaped, "<br>"), "</p>"}));
  }

  Quote quote;
  const std::string source =
      shown_title.empty()
          ? base::StrCat({"<", MarkdownDestination(link), ">"})
          : base::StrCat({"[", MarkdownLinkText(shown_title), "](",
                          MarkdownDestination(link), ")"});
  quote.markdown = base::StrCat({base::JoinString(quoted, "\n"), "\n\n", source});
  quote.html = base::StrCat(
      {"<blockquote>", base::JoinString(html_paragraphs, ""),
       "</blockquote><p><a href=\"", base::EscapeForHTML(spec), "\">",
       base::EscapeForHTML(shown_title.empty() ? std::string_view(spec)
                                                : shown_title),
       "</a></p>"});
  return quote;
}

PageCopy ParsePageCopy(std::string_view json) {
  PageCopy copy;
  std::optional<base::DictValue> dict =
      base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  const std::string* kind = dict ? dict->FindString("kind") : nullptr;
  if (!kind) return copy;

  if (*kind == "text" || *kind == "code") {
    const std::string* text = dict->FindString("text");
    if (!text || base::TrimWhitespaceASCII(*text, base::TRIM_ALL).empty())
      return copy;
    copy.kind = *kind == "text" ? PageCopy::Kind::kText : PageCopy::Kind::kCode;
    copy.text = *text;
    return copy;
  }

  if (*kind == "table") {
    const base::ListValue* rows = dict->FindList("rows");
    const std::optional<int> header = dict->FindInt("header");
    if (!rows || rows->empty() || !header || *header < 0 ||
        static_cast<size_t>(*header) > rows->size())
      return copy;
    Table table;
    for (const base::Value& row : *rows) {
      const base::ListValue* cells = row.GetIfList();
      if (!cells) return copy;
      std::vector<std::string>& out = table.rows.emplace_back();
      for (const base::Value& cell : *cells) {
        const std::string* text = cell.GetIfString();
        if (!text) return copy;
        out.push_back(*text);
      }
    }
    table.header_rows = static_cast<size_t>(*header);
    copy.kind = PageCopy::Kind::kTable;
    copy.table = std::move(table);
  }
  return copy;
}

}  // namespace aux::smart_copy
