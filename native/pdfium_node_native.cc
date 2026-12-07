#include <node_api.h>
#include <fpdfview.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>
#include <mutex>
#include <string>
#include <vector>

#ifndef PDFIUM_NODE_PLATFORM
#define PDFIUM_NODE_PLATFORM "unknown"
#endif

#ifndef PDFIUM_NODE_ARCH
#define PDFIUM_NODE_ARCH "unknown"
#endif

#ifndef PDFIUM_NODE_REVISION
#define PDFIUM_NODE_REVISION "unknown"
#endif

namespace {

std::once_flag pdfium_once;

void InitPdfium() {
  FPDF_InitLibrary();
}

napi_value MakeString(napi_env env, const char* value) {
  napi_value result;
  napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result);
  return result;
}

napi_value MakeBoolean(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

napi_value MakeNumber(napi_env env, double value) {
  napi_value result;
  napi_create_double(env, value, &result);
  return result;
}

void Throw(napi_env env, const char* code, const char* message) {
  napi_throw_error(env, code, message);
}

bool GetNamedValue(napi_env env, napi_value object, const char* name, napi_value* value) {
  bool has_property = false;
  napi_has_named_property(env, object, name, &has_property);
  if (!has_property) {
    return false;
  }

  napi_get_named_property(env, object, name, value);
  return true;
}

uint32_t GetUint32Option(napi_env env, napi_value options, const char* name, uint32_t fallback) {
  napi_value value;
  if (!GetNamedValue(env, options, name, &value)) {
    return fallback;
  }

  uint32_t result = fallback;
  napi_get_value_uint32(env, value, &result);
  return result;
}

double GetDoubleOption(napi_env env, napi_value options, const char* name, double fallback) {
  napi_value value;
  if (!GetNamedValue(env, options, name, &value)) {
    return fallback;
  }

  double result = fallback;
  napi_get_value_double(env, value, &result);
  return result;
}

std::vector<int> GetPages(napi_env env, napi_value options) {
  napi_value pages_value;
  if (!GetNamedValue(env, options, "pages", &pages_value)) {
    Throw(env, "PDFIUM_NODE_INVALID_OPTIONS", "Expected a pages array.");
    return {};
  }

  uint32_t length = 0;
  napi_get_array_length(env, pages_value, &length);

  const uint32_t max_pages = std::min(GetUint32Option(env, options, "maxPages", 32), 32u);
  if (length == 0 || length > max_pages) {
    Throw(env, "PDFIUM_NODE_INVALID_OPTIONS", "pages exceeds the render page limit or is empty.");
    return {};
  }

  std::vector<int> pages;
  pages.reserve(length);

  for (uint32_t index = 0; index < length; index += 1) {
    napi_value page_value;
    napi_get_element(env, pages_value, index, &page_value);

    int32_t page = 0;
    napi_get_value_int32(env, page_value, &page);
    pages.push_back(page);
  }

  return pages;
}

const char* PdfiumLoadErrorCode() {
  switch (FPDF_GetLastError()) {
    case FPDF_ERR_PASSWORD:
      return "PDFIUM_NODE_PASSWORD_REQUIRED";
    case FPDF_ERR_FORMAT:
    case FPDF_ERR_FILE:
      return "PDFIUM_NODE_MALFORMED_PDF";
    default:
      return "PDFIUM_NODE_PDFIUM_ERROR";
  }
}

napi_value RenderPdfPagesRaw(napi_env env, napi_callback_info info) {
  std::call_once(pdfium_once, InitPdfium);

  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

  napi_valuetype callback_type = napi_undefined;
  if (argc == 3) napi_typeof(env, args[2], &callback_type);
  if (callback_type != napi_function) {
    Throw(env, "PDFIUM_NODE_INVALID_OPTIONS", "Expected PDF bytes, render options and an encoder callback.");
    return nullptr;
  }

  bool is_typed_array = false;
  napi_is_typedarray(env, args[0], &is_typed_array);
  if (!is_typed_array) {
    Throw(env, "PDFIUM_NODE_INVALID_OPTIONS", "PDF input must be a Uint8Array.");
    return nullptr;
  }

  napi_typedarray_type type;
  size_t byte_length = 0;
  void* data = nullptr;
  napi_value array_buffer;
  size_t byte_offset = 0;
  napi_get_typedarray_info(
    env,
    args[0],
    &type,
    &byte_length,
    &data,
    &array_buffer,
    &byte_offset);

  if (byte_length == 0) {
    Throw(env, "PDFIUM_NODE_MALFORMED_PDF", "PDF input is empty.");
    return nullptr;
  }

  if (type != napi_uint8_array || byte_length > std::numeric_limits<int>::max()) {
    Throw(env, "PDFIUM_NODE_INVALID_OPTIONS", "Expected a Uint8Array within the PDFium input limit.");
    return nullptr;
  }

  std::vector<int> pages = GetPages(env, args[1]);
  if (pages.empty()) return nullptr;

  FPDF_DOCUMENT document = FPDF_LoadMemDocument(data, static_cast<int>(byte_length), nullptr);
  if (!document) {
    Throw(env, PdfiumLoadErrorCode(), "PDFium failed to load the PDF document.");
    return nullptr;
  }

  const int page_count = FPDF_GetPageCount(document);
  const double requested_scale = GetDoubleOption(env, args[1], "scale", 0);
  const uint32_t max_width = GetUint32Option(env, args[1], "maxWidth", 1000);
  const uint32_t max_pixels = GetUint32Option(env, args[1], "maxPixels", 4000000);

  uint64_t remaining_pixels = std::min(
    GetUint32Option(env, args[1], "maxTotalPixels", 16000000), 16000000u);

  napi_value receiver;
  napi_get_undefined(env, &receiver);

  for (size_t result_index = 0; result_index < pages.size(); result_index += 1) {
    const int requested_page = pages[result_index];
    if (requested_page < 1 || requested_page > page_count) {
      FPDF_CloseDocument(document);
      Throw(env, "PDFIUM_NODE_INVALID_PAGE", "Requested page is outside the document page range.");
      return nullptr;
    }

    FPDF_PAGE page = FPDF_LoadPage(document, requested_page - 1);
    if (!page) {
      FPDF_CloseDocument(document);
      Throw(env, "PDFIUM_NODE_PDFIUM_ERROR", "PDFium failed to load the requested page.");
      return nullptr;
    }

    const double page_width_points = FPDF_GetPageWidth(page);
    const double page_height_points = FPDF_GetPageHeight(page);
    const double scale = requested_scale > 0
      ? requested_scale
      : static_cast<double>(max_width) / page_width_points;
    const double rounded_width = std::round(page_width_points * scale);
    const double rounded_height = std::round(page_height_points * scale);
    // Keep dimensions representable in PDFium's stride and in JPEG headers.
    const auto valid_dimension = [](double size) {
      return std::isfinite(size) && size >= 0 && size <= 65535;
    };
    if (!valid_dimension(rounded_width) || !valid_dimension(rounded_height)) {
      FPDF_ClosePage(page);
      FPDF_CloseDocument(document);
      Throw(env, "PDFIUM_NODE_PIXEL_LIMIT_EXCEEDED", "Rendered bitmap dimensions are out of range.");
      return nullptr;
    }
    const int width = std::max(1, static_cast<int>(rounded_width));
    const int height = std::max(1, static_cast<int>(rounded_height));
    const auto pixels = static_cast<uint64_t>(width) * static_cast<uint64_t>(height);
    if (pixels > max_pixels || pixels > remaining_pixels) {
      FPDF_ClosePage(page);
      FPDF_CloseDocument(document);
      Throw(env, "PDFIUM_NODE_PIXEL_LIMIT_EXCEEDED", "Rendered bitmap exceeds maxPixels or maxTotalPixels.");
      return nullptr;
    }
    remaining_pixels -= pixels;

    FPDF_BITMAP bitmap = FPDFBitmap_Create(width, height, 1);
    if (!bitmap) {
      FPDF_ClosePage(page);
      FPDF_CloseDocument(document);
      Throw(env, "PDFIUM_NODE_PDFIUM_ERROR", "PDFium failed to allocate a bitmap.");
      return nullptr;
    }

    FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xFFFFFFFF);
    FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, FPDF_ANNOT);

    const int stride = FPDFBitmap_GetStride(bitmap);
    const auto* source = static_cast<const uint8_t*>(FPDFBitmap_GetBuffer(bitmap));
    napi_handle_scope scope;
    napi_open_handle_scope(env, &scope);
    void* buffer_data = nullptr;
    napi_value buffer;
    if (napi_create_buffer(env, static_cast<size_t>(pixels) * 4, &buffer_data, &buffer) != napi_ok) {
      FPDFBitmap_Destroy(bitmap);
      FPDF_ClosePage(page);
      FPDF_CloseDocument(document);
      napi_close_handle_scope(env, scope);
      Throw(env, "PDFIUM_NODE_PDFIUM_ERROR", "Could not allocate the RGBA buffer.");
      return nullptr;
    }
    auto* rgba = static_cast<uint8_t*>(buffer_data);

    for (int y = 0; y < height; y += 1) {
      const uint8_t* source_row = source + static_cast<size_t>(y) * stride;
      uint8_t* target_row = rgba + static_cast<size_t>(y) * width * 4;

      for (int x = 0; x < width; x += 1) {
        const uint8_t blue = source_row[x * 4 + 0];
        const uint8_t green = source_row[x * 4 + 1];
        const uint8_t red = source_row[x * 4 + 2];
        const uint8_t alpha = source_row[x * 4 + 3];

        target_row[x * 4 + 0] = red;
        target_row[x * 4 + 1] = green;
        target_row[x * 4 + 2] = blue;
        target_row[x * 4 + 3] = alpha;
      }
    }

    FPDFBitmap_Destroy(bitmap);
    FPDF_ClosePage(page);

    napi_value callback_args[] = {
      MakeNumber(env, requested_page), MakeNumber(env, width), MakeNumber(env, height), buffer
    };
    const napi_status status = napi_call_function(env, receiver, args[2], 4, callback_args, nullptr);
    napi_close_handle_scope(env, scope);
    if (status != napi_ok) {
      FPDF_CloseDocument(document);
      return nullptr;
    }
  }

  FPDF_CloseDocument(document);
  return receiver;
}

napi_value GetNativeBuildInfo(napi_env env, napi_callback_info /* info */) {
  napi_value result;
  napi_create_object(env, &result);

  napi_set_named_property(env, result, "backend", MakeString(env, "node-api"));
  napi_set_named_property(env, result, "platform", MakeString(env, PDFIUM_NODE_PLATFORM));
  napi_set_named_property(env, result, "arch", MakeString(env, PDFIUM_NODE_ARCH));
  napi_set_named_property(env, result, "pdfiumLinked", MakeBoolean(env, true));
  napi_set_named_property(env, result, "pdfiumSource", MakeString(env, "bblanchon/pdfium-binaries"));
  napi_set_named_property(env, result, "pdfiumRevision", MakeString(env, PDFIUM_NODE_REVISION));

  return result;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_value render;
  napi_create_function(
    env,
    "renderPdfPagesRaw",
    NAPI_AUTO_LENGTH,
    RenderPdfPagesRaw,
    nullptr,
    &render);
  napi_set_named_property(env, exports, "renderPdfPagesRaw", render);

  napi_value info;
  napi_create_function(
    env,
    "getNativeBuildInfo",
    NAPI_AUTO_LENGTH,
    GetNativeBuildInfo,
    nullptr,
    &info);
  napi_set_named_property(env, exports, "getNativeBuildInfo", info);

  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
