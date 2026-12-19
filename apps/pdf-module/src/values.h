// Copyright Aux Authors. Licensed under the Apache License, Version 2.0.
#ifndef AUX_PDF_VALUES_H_
#define AUX_PDF_VALUES_H_

#include <node_api.h>

#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace aux::pdf {

inline void Check(napi_status status) {
  if (status != napi_ok)
    throw std::runtime_error("Failed to access PDF argument");
}

// PDFs do carry unpaired surrogates. Each becomes U+FFFD rather than failing
// the whole document.
inline std::string Utf8(std::u16string_view units) {
  std::string out;
  out.reserve(units.size());
  for (size_t i = 0; i < units.size(); ++i) {
    char32_t c = units[i];
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < units.size() &&
        units[i + 1] >= 0xDC00 && units[i + 1] <= 0xDFFF)
      c = 0x10000 + ((c - 0xD800) << 10) + (units[++i] - 0xDC00);
    else if (c >= 0xD800 && c <= 0xDFFF)
      c = 0xFFFD;
    if (c < 0x80) {
      out += static_cast<char>(c);
    } else if (c < 0x800) {
      out += static_cast<char>(0xC0 | c >> 6);
      out += static_cast<char>(0x80 | (c & 0x3F));
    } else if (c < 0x10000) {
      out += static_cast<char>(0xE0 | c >> 12);
      out += static_cast<char>(0x80 | (c >> 6 & 0x3F));
      out += static_cast<char>(0x80 | (c & 0x3F));
    } else {
      out += static_cast<char>(0xF0 | c >> 18);
      out += static_cast<char>(0x80 | (c >> 12 & 0x3F));
      out += static_cast<char>(0x80 | (c >> 6 & 0x3F));
      out += static_cast<char>(0x80 | (c & 0x3F));
    }
  }
  return out;
}

// All handles here live only for the duration of a synchronous Node callback.
class Value {
 public:
  Value(napi_env env, napi_value value) : env_(env), raw_(value) {}

  napi_env env() const { return env_; }
  napi_value raw() const { return raw_; }
  napi_valuetype type() const {
    napi_valuetype result;
    Check(napi_typeof(env_, raw_, &result));
    return result;
  }
  bool has(const char* key) const {
    napi_value object;
    Check(napi_coerce_to_object(env_, raw_, &object));
    bool found;
    Check(napi_has_named_property(env_, object, key, &found));
    return found;
  }
  Value get(const char* key) const {
    if (!has(key))
      throw std::runtime_error(std::string("Missing ") + key);
    napi_value item;
    Check(napi_get_named_property(env_, raw_, key, &item));
    return Value(env_, item);
  }
  std::string text(const char* key) const {
    Value item = get(key);
    if (item.type() != napi_string)
      throw std::runtime_error(std::string(key) + " must be a string");
    return item.string();
  }
  std::string string() const {
    size_t n;
    Check(napi_get_value_string_utf8(env_, raw_, nullptr, 0, &n));
    std::string result(n, '\0');
    Check(napi_get_value_string_utf8(env_, raw_, result.data(), n + 1, &n));
    return result;
  }
  double number(const char* key) const {
    double n;
    if (napi_get_value_double(env_, raw_, &n) != napi_ok || !std::isfinite(n))
      throw std::runtime_error(std::string(key) + " must be a finite number");
    return n;
  }
  std::vector<Value> list(const char* key) const {
    Value array = get(key);
    bool valid;
    Check(napi_is_array(env_, array.raw_, &valid));
    if (!valid)
      throw std::runtime_error(std::string(key) + " must be an array");
    uint32_t count;
    Check(napi_get_array_length(env_, array.raw_, &count));
    std::vector<Value> result;
    for (uint32_t i = 0; i < count; ++i) {
      napi_value entry;
      Check(napi_get_element(env_, array.raw_, i, &entry));
      result.emplace_back(env_, entry);
    }
    return result;
  }

  static Value Object(napi_env env) {
    napi_value object;
    Check(napi_create_object(env, &object));
    return Value(env, object);
  }
  static Value Array(napi_env env) {
    napi_value array;
    Check(napi_create_array(env, &array));
    return Value(env, array);
  }
  static Value String(napi_env env, const std::string& s) {
    napi_value value;
    Check(napi_create_string_utf8(env, s.data(), s.size(), &value));
    return Value(env, value);
  }
  Value& set(const char* key, Value value) {
    Check(napi_set_named_property(env_, raw_, key, value.raw_));
    return *this;
  }
  Value& set(const char* key, double n) {
    napi_value value;
    Check(napi_create_double(env_, n, &value));
    return set(key, Value(env_, value));
  }
  Value& set(const char* key, const std::string& s) {
    return set(key, String(env_, s));
  }
  Value& flag(const char* key, bool b) {
    napi_value value;
    Check(napi_get_boolean(env_, b, &value));
    return set(key, Value(env_, value));
  }
  void append(Value value) {
    uint32_t index;
    Check(napi_get_array_length(env_, raw_, &index));
    Check(napi_set_element(env_, raw_, index, value.raw_));
  }

 private:
  napi_env env_;
  napi_value raw_;
};

}  // namespace aux::pdf
#endif
