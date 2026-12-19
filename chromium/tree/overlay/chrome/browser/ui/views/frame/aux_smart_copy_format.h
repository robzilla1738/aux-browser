// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_COPY_FORMAT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_COPY_FORMAT_H_

#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

#include "url/gurl.h"

// Smart Copy's formats: what ⇧⌘C puts on the clipboard for a selection, and
// what Copy Table As and Copy Code put there for the table or code block the
// context menu was opened on (aux_smart_copy.h). The page sends what it shows
// (chrome/renderer/aux_copy_reader.cc); this turns it into text, here, where it
// can be tested.
namespace aux::smart_copy {

// A table as the page shows it: rows of cell text, a cell that spans rows or
// columns repeated into every place it covers (as spreadsheets read HTML
// tables), the first `header_rows` rows its headings.
struct Table {
  Table();
  Table(const Table&);
  Table& operator=(const Table&);
  ~Table();

  std::vector<std::vector<std::string>> rows;
  size_t header_rows = 0;
};

enum class TableFormat { kMarkdown, kCsv, kJson };

// The table as a GitHub-flavored Markdown table (the headings merged into one
// row, the first row when the table has no headings), as CSV (RFC 4180, every
// row as the page shows it) or as JSON (an object per row keyed by the
// headings, or arrays when there are none). Cell text stays text: "007" is
// never the number 7.
std::string FormatTable(const Table& table, TableFormat format);

// `code` as it would be typed: shell and REPL prompts ($, ❯, PS>, >>>, In [1]:)
// taken off the commands; trailing spaces and the blank lines around it gone.
// The commands' output is left out only from a session: code that starts at a
// prompt and has more than one. Code with a single prompt-looking line, or
// text before its first, keeps every line (`$ npm i foo` then the code that
// uses it), and a `$ x^2 $` line is TeX math, not a prompt.
// Line numbers never reach here: the page leaves out the elements that show
// them (aux_copy_reader.cc).
std::string CleanCode(std::string_view code);

// A quote of `text` from the page titled `title` at `link`, as Markdown
// (a blockquote, then the link) for plain text and as HTML for apps that paste
// rich text.
struct Quote {
  std::string markdown;
  std::string html;
};
Quote QuoteWithLink(std::string_view text,
                    std::string_view title,
                    const GURL& link);

// What the page sent for a copy, checked: anything that isn't exactly one of
// these shapes is kNone, and the copy falls back to the page's link.
struct PageCopy {
  enum class Kind { kNone, kText, kCode, kTable };

  PageCopy();
  PageCopy(PageCopy&&);
  PageCopy& operator=(PageCopy&&);
  ~PageCopy();

  Kind kind = Kind::kNone;
  std::string text;
  Table table;
};
PageCopy ParsePageCopy(std::string_view json);

}  // namespace aux::smart_copy

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_COPY_FORMAT_H_
