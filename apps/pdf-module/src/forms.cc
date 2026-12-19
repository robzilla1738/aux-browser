// Copyright Aux Authors. Licensed under the Apache License, Version 2.0.
#include "document.h"

#include <fpdf_annot.h>
#include <fpdf_edit.h>
#include <fpdf_formfill.h>

#include <algorithm>
#include <cstdlib>
#include <map>
#include <utility>

namespace aux::pdf {
namespace {

using Annotation = Resource<FPDF_ANNOTATION, FPDFPage_CloseAnnot>;

struct Field {
  int page;
  Annotation widget;
  FS_RECTF bounds;
  int kind;
  std::string name;
  std::string choice;
  std::vector<std::string> options;
};

template <typename Getter>
std::string Read(Getter getter) {
  auto bytes = getter(nullptr, 0);
  if (bytes <= sizeof(FPDF_WCHAR))
    return {};
  std::u16string text(bytes / sizeof(FPDF_WCHAR), 0);
  if (getter(reinterpret_cast<FPDF_WCHAR*>(text.data()), bytes) != bytes)
    throw std::runtime_error("Failed to read PDF form field");
  text.pop_back();
  return Utf8(text);
}

struct Form : FPDF_FORMFILLINFO {
  FPDF_FORMHANDLE handle;
  std::vector<Page> pages;
  std::vector<Field> fields;

  explicit Form(FPDF_DOCUMENT document) : FPDF_FORMFILLINFO{} {
    version = 1;
    FFI_GetPage = [](FPDF_FORMFILLINFO* info, FPDF_DOCUMENT, int index) -> FPDF_PAGE {
      auto& loaded = static_cast<Form*>(info)->pages;
      if (index < 0 || static_cast<size_t>(index) >= loaded.size())
        return nullptr;
      return loaded[index].get();
    };
    FFI_GetRotation = [](FPDF_FORMFILLINFO*, FPDF_PAGE page) {
      return FPDFPage_GetRotation(page);
    };
    handle = FPDFDOC_InitFormFillEnvironment(document, this);
    if (!handle)
      throw std::runtime_error("Failed to open PDF form");
  }
  Form(const Form&) = delete;
  Form& operator=(const Form&) = delete;
  ~Form() {
    fields.clear();
    for (const Page& page : pages) {
      if (page)
        FORM_OnBeforeClosePage(page.get(), handle);
    }
    FPDFDOC_ExitFormFillEnvironment(handle);
  }

  template <typename Getter>
  std::string text(FPDF_ANNOTATION annot, Getter getter) const {
    return Read([&](FPDF_WCHAR* buf, unsigned long size) {
      return getter(handle, annot, buf, size);
    });
  }

  FPDF_PAGE attach(FPDF_DOCUMENT document, int index, bool required) {
    while (pages.size() <= static_cast<size_t>(index))
      pages.emplace_back(nullptr, FPDF_ClosePage);
    auto raw = FPDF_LoadPage(document, index);
    if (raw) {
      pages[index].reset(raw);
      FORM_OnAfterLoadPage(raw, handle);
    } else if (required) {
      throw std::runtime_error("Failed to load PDF page " + std::to_string(index + 1));
    }
    return raw;
  }

  void collect(FPDF_DOCUMENT document, int page) {
    fields.clear();
    if (auto raw = attach(document, page, false)) {
      int count = FPDFPage_GetAnnotCount(raw);
      for (int i = 0; i < count; ++i) {
        Annotation annot(FPDFPage_GetAnnot(raw, i), FPDFPage_CloseAnnot);
        if (!annot || FPDFAnnot_GetSubtype(annot.get()) != FPDF_ANNOT_WIDGET)
          continue;
        auto name = text(annot.get(), FPDFAnnot_GetFormFieldName);
        if (name.empty())
          continue;

        FS_RECTF rect{};
        FPDFAnnot_GetRect(annot.get(), &rect);
        int kind = FPDFAnnot_GetFormFieldType(handle, annot.get());
        auto choice = text(annot.get(), FPDFAnnot_GetFormFieldExportValue);
        std::vector<std::string> labels;
        int length = FPDFAnnot_GetOptionCount(handle, annot.get());
        for (int j = 0; j < length; ++j) {
          labels.push_back(Read([&](FPDF_WCHAR* buf, unsigned long size) {
            return FPDFAnnot_GetOptionLabel(handle, annot.get(), j, buf, size);
          }));
        }
        fields.push_back({page, std::move(annot), rect, kind, std::move(name),
                          std::move(choice), std::move(labels)});
      }
    }
  }
};

// Top of the page first, by each widget's lower edge, then left to right.
bool Above(const Field& a, const Field& b) {
  if (a.bounds.bottom != b.bounds.bottom)
    return a.bounds.bottom > b.bounds.bottom;
  return a.bounds.left < b.bounds.left;
}

std::pair<std::string, std::string> FieldType(int kind) {
  switch (kind) {
    case FPDF_FORMFIELD_TEXTFIELD: return {"text", "Tx"};
    case FPDF_FORMFIELD_CHECKBOX: return {"checkbox", "Btn"};
    case FPDF_FORMFIELD_RADIOBUTTON: return {"radio", "Btn"};
    case FPDF_FORMFIELD_PUSHBUTTON: return {"button", "Btn"};
    case FPDF_FORMFIELD_SIGNATURE: return {"signature", "Sig"};
    case FPDF_FORMFIELD_COMBOBOX:
    case FPDF_FORMFIELD_LISTBOX: return {"choice", "Ch"};
    default: return {"unknown", ""};
  }
}

std::string TypeName(int type) {
  switch (type) {
    case FORMTYPE_ACRO_FORM: return "acroform";
    case FORMTYPE_XFA_FULL: return "xfa_full";
    case FORMTYPE_XFA_FOREGROUND: return "xfa_foreground";
    default: return "none";
  }
}

Value Describe(napi_env env, const Form& form, const Field& field) {
  auto item = Value::Object(env);
  auto [type, raw] = FieldType(field.kind);
  auto widget = field.widget.get();
  item.set("page", field.page + 1)
      .set("field_id", field.name)
      .set("name", field.name)
      .set("type", type)
      .set("raw_type", raw)
      .set("value", form.text(widget, FPDFAnnot_GetFormFieldValue))
      .set("flags", FPDFAnnot_GetFormFieldFlags(form.handle, widget));
  auto alt = form.text(widget, FPDFAnnot_GetFormFieldAlternateName);
  if (!alt.empty())
    item.set("alternate_name", alt).set("description", alt);
  if (!field.choice.empty())
    item.set("export_value", field.choice);
  if (!field.options.empty()) {
    auto options = Value::Array(env);
    for (const auto& choice : field.options)
      options.append(Value::String(env, choice));
    item.set("options", options);
  }
  auto box = Value::Object(env);
  const auto& rect = field.bounds;
  box.set("x", rect.left).set("y", rect.bottom)
     .set("width", rect.right - rect.left).set("height", rect.top - rect.bottom);
  return item.set("bounds", box);
}

struct Request {
  std::string value;
  std::vector<FPDF_WCHAR> text;
  bool is_string;
  bool enabled;
};

Request Parse(Value item) {
  Request result{};
  auto type = item.type();
  result.is_string = type == napi_string;
  if (type == napi_null || type == napi_undefined) {
    result.text.push_back(0);
    return result;
  }
  if (type == napi_number) {
    // Any number but zero checks a box, NaN included.
    double number;
    Check(napi_get_value_double(item.env(), item.raw(), &number));
    result.enabled = number != 0;
  } else if (type == napi_boolean) {
    Check(napi_get_value_bool(item.env(), item.raw(), &result.enabled));
  } else if (!result.is_string) {
    throw std::runtime_error("Field value must be a string, number, boolean, or null");
  }
  napi_value value;
  Check(napi_coerce_to_string(item.env(), item.raw(), &value));
  // Going through UTF-8 replaces lone UTF-16 surrogates, while preserving
  // both halves of supplementary characters in the form field.
  result.value = Value(item.env(), value).string();
  value = Value::String(item.env(), result.value).raw();
  size_t size;
  Check(napi_get_value_string_utf16(item.env(), value, nullptr, 0, &size));
  std::u16string utf16(size, 0);
  Check(napi_get_value_string_utf16(item.env(), value, utf16.data(), size + 1, &size));
  result.text.assign(utf16.begin(), utf16.end());
  result.text.push_back(0);
  return result;
}

using Inputs = std::map<std::string, Request>;

Inputs ReadFields(Value options) {
  Inputs inputs;
  for (auto item : options.list("fields")) {
    auto key = item.text(item.has("field_id") ? "field_id" : "name");
    if (!item.has("value"))
      throw std::runtime_error("Missing value for field " + key);
    inputs.insert_or_assign(key, Parse(item.get("value")));
  }
  if (inputs.empty())
    throw std::runtime_error("No field values provided");
  return inputs;
}

// Every widget that shares a requested name, taken together.
struct Outcome {
  bool filled = false;
  std::string error;
};

// A button's appearance state names the export value it shows as on.
std::string State(FPDF_ANNOTATION widget) {
  return Read([&](FPDF_WCHAR* buf, unsigned long size) {
    return FPDFAnnot_GetStringValue(widget, "AS", buf, size);
  });
}

bool On(FPDF_ANNOTATION widget) {
  auto state = State(widget);
  return !state.empty() && state != "Off";
}

// Space toggles a focused button. A click at its centre is the fallback.
void Activate(const Form& form, const Field& field) {
  auto page = form.pages[field.page].get();
  if (FORM_SetFocusedAnnot(form.handle, field.widget.get()) &&
      FORM_OnChar(form.handle, page, ' ', 0)) {
    FORM_ForceToKillFocus(form.handle);
    return;
  }
  const auto& rect = field.bounds;
  double x = (rect.left + rect.right) / 2;
  double y = (rect.bottom + rect.top) / 2;
  if (FORM_OnLButtonDown(form.handle, page, 0, x, y))
    FORM_OnLButtonUp(form.handle, page, 0, x, y);
}

// Each change is read back, so a value PDFium refused is reported.
void Fill(const Form& form, const Field& field, const Request& request, Outcome& outcome) {
  auto widget = field.widget.get();
  auto handle = form.handle;
  auto page = form.pages[field.page].get();
  auto value = [&] { return form.text(widget, FPDFAnnot_GetFormFieldValue); };
  switch (field.kind) {
    case FPDF_FORMFIELD_TEXTFIELD:
      if (FORM_SetFocusedAnnot(handle, widget) && FORM_SelectAllText(handle, page)) {
        FORM_ReplaceSelection(handle, page, request.text.data());
        FORM_ForceToKillFocus(handle);
        outcome.filled = value() == request.value;
      }
      if (!outcome.filled)
        outcome.error = "Failed to update text field";
      return;
    case FPDF_FORMFIELD_LISTBOX:
    case FPDF_FORMFIELD_COMBOBOX: {
      // Moves the selection with Home and the arrow keys, as a person would,
      // from the last selected option. With repeated labels the last one wins.
      int wanted = -1;
      int current = -1;
      for (int i = 0; i < static_cast<int>(field.options.size()); ++i) {
        if (field.options[i] == request.value)
          wanted = i;
        if (FPDFAnnot_IsOptionSelected(handle, widget, i))
          current = i;
      }
      if (wanted >= 0 && FORM_SetFocusedAnnot(handle, widget)) {
        constexpr int kHome = 0x24, kUp = 0x26, kDown = 0x28;
        if (current < 0) {
          current = 0;
          FORM_OnKeyDown(handle, page, kHome, 0);
        }
        int key = current < wanted ? kDown : kUp;
        for (int i = 0; i < std::abs(wanted - current); ++i)
          FORM_OnKeyDown(handle, page, key, 0);
        FORM_ForceToKillFocus(handle);
        outcome.filled = value() == request.value;
      }
      if (!outcome.filled)
        outcome.error = "Value does not match a choice option";
      return;
    }
    case FPDF_FORMFIELD_CHECKBOX: {
      bool enabled = request.enabled;
      if (request.is_string) {
        if (request.value == "true" || request.value == field.choice) {
          enabled = true;
        } else if (request.value.empty() || request.value == "false" || request.value == "Off") {
          enabled = false;
        } else {
          outcome.error = "Value does not match the checkbox export value";
          return;
        }
      }
      if (On(widget) != enabled)
        Activate(form, field);
      outcome.filled = On(widget) == enabled;
      if (!outcome.filled)
        outcome.error = "Failed to update checkbox";
      return;
    }
    case FPDF_FORMFIELD_RADIOBUTTON:
      if (!request.is_string) {
        outcome.error = "Radio fields require an export value string";
        return;
      }
      // Another button in the group carries this value.
      if (field.choice != request.value)
        return;
      if (State(widget) != request.value)
        Activate(form, field);
      outcome.filled = value() == request.value;
      if (!outcome.filled)
        outcome.error = "Failed to update radio field";
      return;
    default:
      outcome.error = "Field type is not fillable";
  }
}

}  // namespace

void Turn(FPDF_DOCUMENT doc, int number, int turns) {
  Form form(doc);
  auto page = form.attach(doc, number - 1, true);
  int rotation = FPDFPage_GetRotation(page);
  if (rotation < 0)
    throw std::runtime_error("Failed to read PDF page rotation");
  FPDFPage_SetRotation(page, ((rotation + turns) % 4 + 4) % 4);
}

void DrawPage(FPDF_DOCUMENT doc, int number, const std::string& path, double limit, Value result) {
  Form form(doc);
  auto page = form.attach(doc, number - 1, true);
  Render(page, form.handle, path, limit, result);
}

Value GetFormFields(Value options) {
  auto doc = Open(options.text("filePath"));
  auto env = options.env();
  auto fields = Value::Array(env);
  int type = FPDF_GetFormType(doc.get());
  Form form(doc.get());
  size_t count = 0;
  for (int page = 0; page < FPDF_GetPageCount(doc.get()); ++page) {
    form.collect(doc.get(), page);
    std::stable_sort(form.fields.begin(), form.fields.end(), Above);
    count += form.fields.size();
    for (const Field& field : form.fields)
      fields.append(Describe(env, form, field));
  }
  return Value::Object(env)
      .set("pageCount", FPDF_GetPageCount(doc.get()))
      .flag("hasFormFields", count > 0)
      .set("fieldCount", static_cast<double>(count))
      .set("formType", TypeName(type))
      .flag("supportsXfa", false)
      .set("fields", fields);
}

Value FillFormFields(Value options) {
  auto source = options.text("filePath");
  auto output = options.text("outputPath");
  auto inputs = ReadFields(options);
  auto doc = Open(source);
  if (FPDF_GetFormType(doc.get()) >= FORMTYPE_XFA_FULL)
    throw std::runtime_error("XFA forms are not supported");

  auto env = options.env();
  auto filled = Value::Array(env);
  auto missing = Value::Array(env);
  auto invalid = Value::Array(env);
  size_t count = 0;
  {
    Form form(doc.get());
    // PDFium populates widget appearance streams when each page is loaded.
    // Apply page-local changes, in annotation order, before the next page.
    std::map<std::string, Outcome> outcomes;
    for (int page = 0; page < FPDF_GetPageCount(doc.get()); ++page) {
      form.collect(doc.get(), page);
      for (const Field& field : form.fields) {
        auto request = inputs.find(field.name);
        if (request == inputs.end())
          continue;
        auto& outcome = outcomes[field.name];
        if (!outcome.filled)
          Fill(form, field, request->second, outcome);
      }
    }
    for (const auto& input : inputs) {
      const auto& key = input.first;
      auto outcome = outcomes.find(key);
      if (outcome == outcomes.end()) {
        missing.append(Value::String(env, key));
      } else if (outcome->second.filled) {
        filled.append(Value::String(env, key));
        ++count;
      } else {
        const auto& error = outcome->second.error;
        invalid.append(Value::Object(env).set("field_id", key)
                           .set("message", error.empty() ? "No matching field option" : error));
      }
    }
  }
  Save(doc.get(), output);
  return Value::Object(env)
      .flag("success", count == inputs.size())
      .set("outputPath", output)
      .set("filledCount", static_cast<double>(count))
      .set("filledFields", filled)
      .set("missingFields", missing)
      .set("invalidFields", invalid);
}

}  // namespace aux::pdf
