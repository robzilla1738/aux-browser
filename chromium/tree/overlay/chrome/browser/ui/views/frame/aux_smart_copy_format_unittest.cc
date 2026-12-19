// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_smart_copy_format.h"

#include <string>

#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace aux::smart_copy {
namespace {

Table MakeTable(std::vector<std::vector<std::string>> rows, size_t header) {
  Table table;
  table.rows = std::move(rows);
  table.header_rows = header;
  return table;
}

TEST(AuxSmartCopyFormatTest, MarkdownTableWithHeadings) {
  const Table table =
      MakeTable({{"Name", "Price"}, {"Tea", "$3"}, {"A | B", "line\nbreak"}}, 1);
  EXPECT_EQ(
      "| Name | Price |\n"
      "| --- | --- |\n"
      "| Tea | $3 |\n"
      "| A \\| B | line<br>break |",
      FormatTable(table, TableFormat::kMarkdown));
}

TEST(AuxSmartCopyFormatTest, MarkdownTableWithoutHeadingsUsesTheFirstRow) {
  const Table table = MakeTable({{"a", "b"}, {"c"}}, 0);
  EXPECT_EQ("| a | b |\n| --- | --- |\n| c |  |",
            FormatTable(table, TableFormat::kMarkdown));
}

TEST(AuxSmartCopyFormatTest, MultiRowHeadingsMerge) {
  // <th rowspan=2>City</th><th colspan=2>Population</th> over 2010 and 2020,
  // repeated into every place the spans cover.
  const Table table = MakeTable({{"City", "Population", "Population"},
                                 {"City", "2010", "2020"},
                                 {"Oslo", "583", "697"}},
                                2);
  EXPECT_EQ(
      "| City | Population 2010 | Population 2020 |\n"
      "| --- | --- | --- |\n"
      "| Oslo | 583 | 697 |",
      FormatTable(table, TableFormat::kMarkdown));
  EXPECT_EQ(
      "[\n"
      "  {\n"
      "    \"City\": \"Oslo\",\n"
      "    \"Population 2010\": \"583\",\n"
      "    \"Population 2020\": \"697\"\n"
      "  }\n"
      "]",
      FormatTable(table, TableFormat::kJson));
}

TEST(AuxSmartCopyFormatTest, CsvQuotesOnlyWhatNeedsIt) {
  const Table table = MakeTable(
      {{"Name", "Note"}, {"Smith, J", "said \"hi\""}, {"x", "two\nlines"},
       {" pad", "007"}},
      1);
  EXPECT_EQ(
      "Name,Note\n"
      "\"Smith, J\",\"said \"\"hi\"\"\"\n"
      "x,\"two\nlines\"\n"
      "\" pad\",007",
      FormatTable(table, TableFormat::kCsv));
}

TEST(AuxSmartCopyFormatTest, JsonKeepsTextAndNamesEveryColumn) {
  const Table table =
      MakeTable({{"Id", "", "Id"}, {"007", "x", "y"}}, 1);
  EXPECT_EQ(
      "[\n"
      "  {\n"
      "    \"Id\": \"007\",\n"
      "    \"Column 2\": \"x\",\n"
      "    \"Id 2\": \"y\"\n"
      "  }\n"
      "]",
      FormatTable(table, TableFormat::kJson));
}

TEST(AuxSmartCopyFormatTest, JsonWithoutHeadingsIsRows) {
  EXPECT_EQ("[\n  [\"a\", \"b\"],\n  [\"c\", \"\"]\n]",
            FormatTable(MakeTable({{"a", "b"}, {"c"}}, 0), TableFormat::kJson));
  EXPECT_EQ("[]", FormatTable(MakeTable({{"Only", "Headings"}}, 1),
                              TableFormat::kJson));
}

TEST(AuxSmartCopyFormatTest, CodeKeepsWhatItIs) {
  EXPECT_EQ("int main() {\n  return 0;\n}",
            CleanCode("\n  \nint main() {\xC2\xA0\n  return 0;   \r\n}\n\n"));
  // A % or # at the start of a line is a comment, not a prompt.
  EXPECT_EQ("% MATLAB comment\n# shell comment\nx = 1",
            CleanCode("% MATLAB comment\n# shell comment\nx = 1"));
}

TEST(AuxSmartCopyFormatTest, ShellSessionKeepsOnlyTheCommands) {
  EXPECT_EQ("npm install aux\nls -la",
            CleanCode("$ npm install aux\nadded 3 packages\n$\n$ ls -la\n"
                      "total 0\n"));
  EXPECT_EQ("docker run \\\n  --rm image\necho done",
            CleanCode("\xE2\x9D\xAF docker run \\\n  --rm image\n"
                      "\xE2\x9D\xAF echo done\ndone"));
  EXPECT_EQ("Get-Process\ndir",
            CleanCode("PS> Get-Process\nHandles  NPM(K)\n"
                      "PS C:\\Users\\me> dir\n"));
}

TEST(AuxSmartCopyFormatTest, SessionOutputMayHaveBlankLines) {
  EXPECT_EQ("git status\ngit log -1",
            CleanCode("$ git status\nOn branch main\n\nnothing to commit\n"
                      "$ git log -1\ncommit abc"));
}

TEST(AuxSmartCopyFormatTest, OnePromptKeepsTheCodeAfterIt) {
  EXPECT_EQ("npm i foo\nconst foo = require('foo');",
            CleanCode("$ npm i foo\nconst foo = require('foo');"));
  EXPECT_EQ("def f():\n    return 1\nprint(f())",
            CleanCode(">>> def f():\n...     return 1\n...\nprint(f())"));
  // Text before the first prompt: an install step under its heading.
  EXPECT_EQ("# install both\nnpm i foo\nnpm i bar\nconst foo = 1;",
            CleanCode("# install both\n$ npm i foo\n$ npm i bar\n"
                      "const foo = 1;"));
}

TEST(AuxSmartCopyFormatTest, TexMathIsNotAPrompt) {
  for (const char* code : {"Area:\n$ x^2 $\nfor x > 0",
                           "$ x^2 $\n$ y^2 + z^2 $",
                           "jQuery\n$\n  .ajax(url)"}) {
    EXPECT_EQ(code, CleanCode(code)) << code;
  }
}

TEST(AuxSmartCopyFormatTest, PythonSessionKeepsStatements) {
  EXPECT_EQ("for i in range(2):\n    print(i)\nx = 1",
            CleanCode(">>> for i in range(2):\n...     print(i)\n...\n0\n1\n"
                      ">>> x = 1"));
  EXPECT_EQ("def f():\n    return 1\nf()",
            CleanCode("In [1]: def f():\n   ...:     return 1\n   ...:\n\n"
                      "In [2]: f()\nOut[2]: 1"));
}

TEST(AuxSmartCopyFormatTest, QuoteWithLink) {
  const Quote quote = QuoteWithLink(
      "  First line\nsecond line\n\n\n\nNext <para>  \n",
      "Aux [beta] notes",
      GURL("https://example.com/wiki/Foo_(bar)#:~:text=First%20line"));
  EXPECT_EQ(
      "> First line\n"
      "> second line\n"
      ">\n"
      "> Next <para>\n"
      "\n"
      "[Aux \\[beta\\] notes](https://example.com/wiki/Foo_%28bar%29"
      "#:~:text=First%20line)",
      quote.markdown);
  EXPECT_EQ(
      "<blockquote><p>First line<br>second line</p><p>Next &lt;para&gt;</p>"
      "</blockquote><p><a href=\"https://example.com/wiki/Foo_(bar)"
      "#:~:text=First%20line\">Aux [beta] notes</a></p>",
      quote.html);
}

TEST(AuxSmartCopyFormatTest, QuoteWithoutATitleShowsTheLink) {
  const Quote quote = QuoteWithLink("Hi", "", GURL("https://a.test/"));
  EXPECT_EQ("> Hi\n\n<https://a.test/>", quote.markdown);
  EXPECT_EQ(
      "<blockquote><p>Hi</p></blockquote><p><a href=\"https://a.test/\">"
      "https://a.test/</a></p>",
      quote.html);
}

TEST(AuxSmartCopyFormatTest, ParsesWhatThePageSent) {
  PageCopy text = ParsePageCopy(R"({"kind":"text","text":"Hello"})");
  EXPECT_EQ(PageCopy::Kind::kText, text.kind);
  EXPECT_EQ("Hello", text.text);

  PageCopy code = ParsePageCopy(R"({"kind":"code","text":"ls"})");
  EXPECT_EQ(PageCopy::Kind::kCode, code.kind);

  PageCopy table = ParsePageCopy(
      R"({"kind":"table","header":1,"rows":[["A","B"],["1","2"]]})");
  ASSERT_EQ(PageCopy::Kind::kTable, table.kind);
  EXPECT_EQ(1u, table.table.header_rows);
  ASSERT_EQ(2u, table.table.rows.size());
  EXPECT_EQ("2", table.table.rows[1][1]);
}

TEST(AuxSmartCopyFormatTest, AnythingElseIsNothing) {
  for (const char* json :
       {"", "nope", "[]", R"({"kind":"none"})", R"({"kind":"text"})",
        R"({"kind":"text","text":"  "})", R"({"kind":"table","rows":[]})",
        R"({"kind":"table","header":3,"rows":[["a"]]})",
        R"({"kind":"table","header":0,"rows":[["a",1]]})",
        R"({"kind":"table","header":-1,"rows":[["a"]]})"}) {
    EXPECT_EQ(PageCopy::Kind::kNone, ParsePageCopy(json).kind) << json;
  }
}

}  // namespace
}  // namespace aux::smart_copy
