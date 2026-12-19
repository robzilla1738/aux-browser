// Copyright Aux Authors. Licensed under the Apache License, Version 2.0.
#ifndef AUX_PDF_DOCUMENT_H_
#define AUX_PDF_DOCUMENT_H_

#include <fpdfview.h>
#include <fpdf_formfill.h>

#include <memory>
#include <string>
#include <vector>

#include "values.h"

namespace aux::pdf {

template <typename T, auto Close>
using Resource = std::unique_ptr<std::remove_pointer_t<T>, decltype(Close)>;

// PDFium keeps the source open until FPDF_CloseDocument, so an output that
// replaces it by rename never changes what this document reads.
class Document {
 public:
  explicit Document(FPDF_DOCUMENT handle) : doc_(handle, FPDF_CloseDocument) {}
  FPDF_DOCUMENT get() const { return doc_.get(); }
  explicit operator bool() const { return doc_ != nullptr; }

 private:
  Resource<FPDF_DOCUMENT, FPDF_CloseDocument> doc_;
};

using Page = Resource<FPDF_PAGE, FPDF_ClosePage>;

// A partially written result is never visible at the requested path.
class Output {
 public:
  Output(const std::string& path, const char* failure);
  Output(const Output&) = delete;
  Output& operator=(const Output&) = delete;
  ~Output();

  bool append(const void* data, size_t size);
  void publish();

 private:
  std::string destination_;
  std::string temporary_;
  const char* failure_;
  int fd_;
  bool failed_ = false;
};

Document Open(const std::string& path);
void Save(FPDF_DOCUMENT doc, const std::string& destination);
Value ExtractText(Value options);
Value Merge(Value options);
Value Rotate(Value options);
Value Split(Value options);
Value GetFormFields(Value options);
Value RenderPages(Value options);
Value FillFormFields(Value options);
void Turn(FPDF_DOCUMENT doc, int number, int turns);
void DrawPage(FPDF_DOCUMENT doc, int number, const std::string& path, double limit, Value result);
void Render(FPDF_PAGE page, FPDF_FORMHANDLE form, const std::string& path,
            double limit, Value result);

}  // namespace aux::pdf
#endif
