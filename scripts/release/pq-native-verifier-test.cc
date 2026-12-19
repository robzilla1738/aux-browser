#include "pq-native-verifier.h"

#include <fcntl.h>
#include <unistd.h>

#include <array>
#include <algorithm>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

std::vector<uint8_t> Read(const char *path) {
  std::ifstream file(path, std::ios::binary);
  if (!file) return {};
  return {std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>()};
}

struct FloorContext {
  AuxPqReleaseFloor floor;
  bool available;
  int reads = 0;
};

int ReadFloor(void *value, AuxPqReleaseFloor *out) {
  FloorContext *context = static_cast<FloorContext *>(value);
  ++context->reads;
  if (!context->available) return 0;
  *out = context->floor;
  return 1;
}

int main(int argc, char **argv) {
  if (argc != 16) return 2;
  const auto old_key = Read(argv[2]), new_key = Read(argv[3]);
  const auto bundle = Read(argv[4]), artifact = Read(argv[5]);
  if (old_key.empty() || new_key.empty() || bundle.empty() || artifact.empty()) return 2;
  const AuxPqReleaseRoot roots[] = {
      {old_key.data(), old_key.size(), "fixture-root", 1, 760, 800},
      {new_key.data(), new_key.size(), "successor-root", 2, 790, 0},
  };
  FloorContext context = {{std::stoull(argv[12]), std::stoull(argv[13]), std::stoull(argv[14])},
                          std::string(argv[15]) == "available"};
  AuxPqReleaseTrust trust = {1, 2, roots, 2, argv[6], std::stoull(argv[7]), std::stoull(argv[8]),
                             1, ReadFloor, &context, std::stoull(argv[10]),
                             std::string(argv[11]) == "-" ? nullptr : argv[11]};
  const std::string mode(argv[1]);
  if (mode == "feed-bad-format") trust.format_version = 2;
  if (mode == "feed-bad-generation") trust.generation = 1;
  if (mode == "feed-no-floor") trust.read_floor = nullptr;
  int accepted;
  if (mode == "feed" || mode == "feed-bad-format" || mode == "feed-bad-generation" ||
      mode == "feed-no-floor") {
    accepted = AuxPqVerifyFeed(bundle.data(), bundle.size(), &trust, argv[9],
                               artifact.data(), artifact.size());
  } else if (mode == "archive") {
    const int fd = open(argv[5], O_RDONLY | O_NOFOLLOW);
    if (fd < 0) return 2;
    accepted = AuxPqVerifyArchive(bundle.data(), bundle.size(), &trust, argv[9], fd);
    close(fd);
  } else if (mode == "reader" || mode == "reader-successor" || mode == "reader-tamper" ||
             mode == "reader-truncate" || mode == "reader-reorder") {
    const int fd = open(argv[5], O_RDWR | O_NOFOLLOW);
    if (fd < 0) return 2;
    AuxPqArchiveReader *reader = AuxPqOpenArchiveReader(bundle.data(), bundle.size(),
                                                        &trust, argv[9], fd);
    if (!reader) { close(fd); return 1; }
    std::array<uint8_t, 300> output;
    AuxPqReleaseFloor signed_floor = {0, 0, 0};
    accepted = AuxPqArchiveReaderAcceptedFloor(reader, &signed_floor) &&
        signed_floor.sequence == std::stoull(argv[10]) &&
        signed_floor.build == std::stoull(argv[10]) &&
        signed_floor.epoch == (mode == "reader-successor" ? 2u : 1u) &&
        AuxPqArchiveReaderLength(reader) == artifact.size() &&
        AuxPqArchiveReaderRead(reader, output.data(), output.size(), 65500) ==
            static_cast<ssize_t>(output.size()) &&
        std::equal(output.begin(), output.end(), artifact.begin() + 65500);
    if (mode == "reader-tamper") {
      const uint8_t changed = artifact[70000] ^ 1;
      accepted = accepted && pwrite(fd, &changed, 1, 70000) == 1 &&
          AuxPqArchiveReaderRead(reader, output.data(), output.size(), 70000) == -1 &&
          AuxPqArchiveReaderRead(reader, output.data(), output.size(), 0) == -1;
    } else if (mode == "reader-truncate") {
      accepted = accepted && ftruncate(fd, 120000) == 0 &&
          AuxPqArchiveReaderRead(reader, output.data(), output.size(), 140000) == -1;
    } else if (mode == "reader-reorder") {
      const uint8_t first = artifact[100], second = artifact[70000];
      accepted = accepted && pwrite(fd, &second, 1, 100) == 1 &&
          pwrite(fd, &first, 1, 70000) == 1 &&
          AuxPqArchiveReaderRead(reader, output.data(), output.size(), 100) == -1;
    }
    AuxPqCloseArchiveReader(reader);
    close(fd);
  } else {
    return 2;
  }
  if (accepted && context.reads != 1) return 2;
  return accepted ? 0 : 1;
}
