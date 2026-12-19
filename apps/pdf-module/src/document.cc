// Copyright Aux Authors. Licensed under the Apache License, Version 2.0.
#include "document.h"

#include <fpdf_edit.h>
#include <fpdf_ppo.h>
#include <fpdf_save.h>
#include <fpdf_text.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <numeric>
#include <utility>

namespace aux::pdf {
namespace {

std::vector<int> Selection(FPDF_DOCUMENT doc, Value options) {
  int total = FPDF_GetPageCount(doc);
  if (!options.has("pages")) {
    std::vector<int> pages(total);
    std::iota(pages.begin(), pages.end(), 1);
    return pages;
  }

  auto items = options.list("pages");
  if (items.empty())
    throw std::runtime_error("pages must not be empty");
  std::vector<int> pages;
  for (auto item : items) {
    double number;
    if (napi_get_value_double(item.env(), item.raw(), &number) != napi_ok ||
        !(number >= 1 && number <= total) || std::trunc(number) != number)
      throw std::runtime_error("pages contains an invalid page number");
    pages.push_back(static_cast<int>(number));
  }
  return pages;
}

Document Blank() {
  Document result(FPDF_CreateNewDocument());
  if (!result)
    throw std::runtime_error("Failed to create PDF");
  return result;
}

void Import(FPDF_DOCUMENT dest, FPDF_DOCUMENT src, std::vector<int> pages,
            const std::string& failure) {
  for (auto& n : pages)
    --n;
  if (!FPDF_ImportPagesByIndex(dest, src, pages.data(), pages.size(),
                               FPDF_GetPageCount(dest)))
    throw std::runtime_error(failure);
}

std::string PagePath(const std::string& directory, int n, const char* extension) {
  char name[48];
  std::snprintf(name, sizeof(name), "page_%03d.%s", n, extension);
  return (std::filesystem::path(directory) / name).string();
}

Value Results(Value options, FPDF_DOCUMENT doc, Value pages) {
  auto result = Value::Object(options.env());
  result.set("pageCount", FPDF_GetPageCount(doc)).set("pages", pages);
  return result;
}

struct Writer : FPDF_FILEWRITE {
  Output output;
  explicit Writer(const std::string& path)
      : FPDF_FILEWRITE{1, Write}, output(path, "Failed to write PDF") {}
  static int Write(FPDF_FILEWRITE* base, const void* data, unsigned long size) {
    return static_cast<Writer*>(base)->output.append(data, size);
  }
};

}  // namespace

Output::Output(const std::string& path, const char* failure)
    : destination_(path), failure_(failure) {
  auto parent = std::filesystem::path(path).parent_path();
  if (!parent.empty())
    std::filesystem::create_directories(parent);
  // Created like any new file, 0666 less the umask, under a fresh name.
  for (int attempt = 0; attempt < 100; ++attempt) {
    char name[24];
    std::snprintf(name, sizeof(name), ".aux-pdf-%08x", arc4random());
    temporary_ = (parent / name).string();
    fd_ = open(temporary_.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0666);
    if (fd_ >= 0 || errno != EEXIST)
      break;
  }
  if (fd_ < 0) {
    temporary_.clear();
    throw std::runtime_error(failure_);
  }
}

Output::~Output() {
  if (fd_ >= 0)
    close(fd_);
  if (!temporary_.empty())
    unlink(temporary_.c_str());
}

bool Output::append(const void* data, size_t size) {
  auto* cursor = static_cast<const unsigned char*>(data);
  while (size && !failed_) {
    ssize_t count = write(fd_, cursor, size);
    if (count < 0 && errno == EINTR)
      continue;
    if (count <= 0) {
      failed_ = true;
      break;
    }
    size -= static_cast<size_t>(count);
    cursor += count;
  }
  return !failed_;
}

void Output::publish() {
  if (close(std::exchange(fd_, -1)) || failed_ ||
      std::rename(temporary_.c_str(), destination_.c_str()))
    throw std::runtime_error(failure_);
  temporary_.clear();
}

// PDFium reads the file as it needs it rather than copying it into memory.
Document Open(const std::string& path) {
  if (path.empty() || path.contains('\0'))
    throw std::runtime_error("Failed to open PDF file");
  struct stat info;
  if (stat(path.c_str(), &info))
    throw std::runtime_error("Failed to open PDF file");
  if (!S_ISREG(info.st_mode))
    throw std::runtime_error("Failed to read PDF file");
  if (!info.st_size)
    throw std::runtime_error("PDF file is empty");
  if (info.st_size > 256 * 1024 * 1024)
    throw std::runtime_error("PDF file exceeds maximum supported size");
  Document doc(FPDF_LoadDocument(path.c_str(), nullptr));
  if (!doc)
    throw std::runtime_error("Failed to open PDF (PDFium error " +
                             std::to_string(FPDF_GetLastError()) + ")");
  return doc;
}

void Save(FPDF_DOCUMENT doc, const std::string& destination) {
  Writer writer(destination);
  if (!FPDF_SaveAsCopy(doc, &writer, FPDF_NO_INCREMENTAL))
    throw std::runtime_error("Failed to write PDF");
  writer.output.publish();
}

Value ExtractText(Value options) {
  auto doc = Open(options.text("filePath"));
  auto env = options.env();
  auto pages = Value::Array(env);
  for (int n : Selection(doc.get(), options)) {
    Page page(FPDF_LoadPage(doc.get(), n - 1), FPDF_ClosePage);
    if (!page)
      throw std::runtime_error("Failed to read PDF page " + std::to_string(n));
    Resource<FPDF_TEXTPAGE, FPDFText_ClosePage> text(FPDFText_LoadPage(page.get()),
                                                     FPDFText_ClosePage);
    int count = text ? FPDFText_CountChars(text.get()) : -1;
    if (count < 0)
      throw std::runtime_error("Failed to read PDF text on page " + std::to_string(n));
    std::u16string buffer(static_cast<size_t>(count) + 1, 0);
    int copied = FPDFText_GetText(text.get(), 0, count,
                                  reinterpret_cast<unsigned short*>(buffer.data()));
    buffer.resize(copied > 0 ? copied - 1 : 0);
    pages.append(Value::Object(env).set("page", n).set("text", Utf8(buffer)));
  }
  return Results(options, doc.get(), pages);
}

Value Merge(Value options) {
  auto files = options.list("files");
  if (files.empty())
    throw std::runtime_error("files must not be empty");
  auto destination = options.text("outputPath");
  auto merged = Blank();
  for (auto input : files) {
    auto path = input.text("filePath");
    auto src = Open(path);
    Import(merged.get(), src.get(), Selection(src.get(), input), "Failed to merge PDF " + path);
  }
  Save(merged.get(), destination);
  return Value::Object(options.env()).set("outputPath", destination)
      .set("pageCount", FPDF_GetPageCount(merged.get()));
}

Value Rotate(Value options) {
  auto source = options.text("filePath");
  auto destination = options.text("outputPath");
  auto angle = options.get("degrees").number("degrees");
  if (angle == 0 || std::abs(angle) > 270 || std::fmod(angle, 90) != 0)
    throw std::runtime_error("degrees must be -270, -180, -90, 90, 180, or 270");
  auto doc = Open(source);
  auto pages = Value::Array(options.env());
  for (int n : Selection(doc.get(), options)) {
    Turn(doc.get(), n, static_cast<int>(angle / 90));
    auto list = pages.raw();
    uint32_t index;
    napi_value item;
    Check(napi_get_array_length(options.env(), list, &index));
    Check(napi_create_int32(options.env(), n, &item));
    Check(napi_set_element(options.env(), list, index, item));
  }
  Save(doc.get(), destination);
  return Value::Object(options.env()).set("outputPath", destination)
      .set("pageCount", FPDF_GetPageCount(doc.get())).set("pages", pages);
}

Value Split(Value options) {
  auto source = options.text("filePath");
  auto directory = options.text("outputDir");
  auto doc = Open(source);
  auto selection = Selection(doc.get(), options);
  std::filesystem::create_directories(directory);
  auto pages = Value::Array(options.env());
  for (int n : selection) {
    auto dest = Blank();
    Import(dest.get(), doc.get(), {n}, "Failed to split PDF page " + std::to_string(n));
    auto path = PagePath(directory, n, "pdf");
    Save(dest.get(), path);
    pages.append(Value::Object(options.env()).set("page", n).set("path", path));
  }
  return Results(options, doc.get(), pages);
}

Value RenderPages(Value options) {
  auto source = options.text("filePath");
  auto directory = options.text("outputDir");
  auto size = options.has("maxDimension")
                  ? options.get("maxDimension").number("maxDimension")
                  : 1600;
  if (size < 256 || size > 4096)
    throw std::runtime_error("maxDimension must be between 256 and 4096");
  auto doc = Open(source);
  auto selection = Selection(doc.get(), options);
  std::filesystem::create_directories(directory);
  auto pages = Value::Array(options.env());
  for (int n : selection) {
    auto path = PagePath(directory, n, "png");
    auto item = Value::Object(options.env());
    item.set("page", n).set("path", path);
    DrawPage(doc.get(), n, path, size, item);
    pages.append(item);
  }
  return Results(options, doc.get(), pages);
}

}  // namespace aux::pdf
