// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include <cstdint>
#include <vector>

#include "base/base64.h"
#include "base/containers/span.h"
#include "chrome/services/aux_document/media_jobs.h"
#include "testing/gtest/include/gtest/gtest.h"
namespace aux::document {
namespace {
std::vector<uint8_t> Wave() {
  std::vector<uint8_t> bytes(44 + 3200, 0);
  auto text = [&](size_t at, std::string_view value) {
    base::span(bytes)
        .subspan(at, value.size())
        .copy_from(base::as_byte_span(value));
  };
  auto number = [&](size_t at, uint32_t value, int count) {
    for (int i = 0; i < count; ++i) {
      bytes[at + i] = (value >> (i * 8)) & 255;
    }
  };
  text(0, "RIFF");
  number(4, bytes.size() - 8, 4);
  text(8, "WAVEfmt ");
  number(16, 16, 4);
  number(20, 1, 2);
  number(22, 1, 2);
  number(24, 16000, 4);
  number(28, 32000, 4);
  number(32, 2, 2);
  number(34, 16, 2);
  text(36, "data");
  number(40, 3200, 4);
  return bytes;
}
TEST(AuxAudioInspection, DecodesWholeImmutableWaveWithoutRetainedSamples) {
  const auto bytes = Wave();
  const auto before = bytes;
  auto result = InspectAudio(bytes, "audio/wav");
  ASSERT_TRUE(result.failure.empty()) << result.failure;
  EXPECT_TRUE(result.outputs.empty());
  const auto* audio = result.report.FindDict("audio");
  ASSERT_TRUE(audio);
  EXPECT_EQ(audio->FindDouble("decodedFrames"), 1600);
  EXPECT_EQ(audio->FindInt("sampleRate"), 16000);
  EXPECT_EQ(audio->FindInt("channels"), 1);
  EXPECT_EQ(audio->FindDouble("durationSeconds"), 0.1);
  EXPECT_TRUE(audio->FindBool("complete").value_or(false));
  EXPECT_EQ(bytes, before);
}
TEST(AuxAudioInspection, RejectsTruncatedOrFalselyDeclaredSources) {
  auto bytes = Wave();
  EXPECT_FALSE(InspectAudio(bytes, "audio/mpeg").failure.empty());
  bytes.pop_back();
  EXPECT_FALSE(InspectAudio(bytes, "audio/wav").failure.empty());
  bytes[4] -= 1;
  EXPECT_FALSE(InspectAudio(bytes, "audio/wav").failure.empty());
  bytes = Wave();
  bytes[22] = 3;
  EXPECT_FALSE(InspectAudio(bytes, "audio/wav").failure.empty());
  bytes = Wave();
  bytes[40] -= 2;
  EXPECT_FALSE(InspectAudio(bytes, "audio/wav").failure.empty());
  EXPECT_FALSE(InspectAudio({}, "audio/wav").failure.empty());
}
// Synthetic 440Hz / 200ms mono sources generated locally with FFmpeg. No user
// audio.
TEST(AuxAudioInspection,
     ValidatesCompleteCompressedContainersAndDecodedFrames) {
  const std::pair<std::string_view, std::string_view> sources[] = {
      {"audio/flac",
       "ZkxhQwAAACIEAAQAAABvAAGPA+"
       "gA8AAADIBO9t9rRzHnHF0T8yjdE5gkhAAALAwAAABMYXZmNjMuMS4xMDIBAAAAFAAAAGVuY"
       "29k"
       "ZXI9TGF2ZjYzLjEuMTAy//ilCACqTgAAAsAFawftCjIMKg3FDvbmKYzIFfGoJGfTgNN/"
       "1n8bgAEsKTQKZQKYSmQiZMlJM58yhKZh"
       "oUM5MKGcw58k8w5CIZknChhSclCk0JSUJmEQmZhnhSZMkIhmQ84TMkoVDlIWEochEMwiGWG"
       "aBnOHmTJJmFhmUhQpk5QpkykySeSZ"
       "SaBTPJQpQ5OFDkLDhZlAszKZJQ5zoFM0kyWZ4UIUmGhLCk0CmUCmEpkImTJSTOfMoSmYaFD"
       "OTChnMOfJPMOQiGZJwoYUnJQpNCUl"
       "CZhEJmYZ4UmTJCIZkPOEzJKFQ5SFhKHIRDMIhlhmgZzh5kySZhYZlIUKZOUKZMpMknkmUmg"
       "UzyUKUOThQ5Cw4WZQLMymSUOc6BTN"
       "JMlmeFCFJhoSwpNAplAphKZCJkyUkznzKEpmGhQzkwoZzDnyTzDkIhmScKGFJyUKTQlJQmY"
       "RCZmGeFJkyQiGZDzhMyShUOUhYShy"
       "EQzCWb7/+KUIAa1MDYEOxw+cD/sP3w9KDkHmLJSvWDNv6N/UUQm/"
       "CgAJYFCykMww5JMwIkzKShEpMlCmTChkknmZToEQoZnChQLJ"
       "MKHIUnCkygRJhhQwkoFJSdAiZplJSZmBECUJhYbChsCIUIgRChzCRChMNMpSfMiBzMOFAw5"
       "woZyhT8kzMMkIgUKZkoUIhPKFJocl"
       "DmEQOUoUuEQ4ckIgZkMw4czIgRhZQlIShSEiBQoEQKFJlgULKQzDDkkzAiTMpKESkyUKZMK"
       "GSSeZlOgRChmcKFAskwochScKTKBE"
       "mGFDCSgUlJ0CJmmUlJmYEQJQmFhsKGwIhQiBEKHMJEKEw0ylJ8yIHMw4UDDnChnKFPyTMwy"
       "QiBQpmShQiE8oUmhyUOYRA5ShS4RD"
       "hyQiBmQzDhzMiBGFlCUhKFISIFCgRAoUmWBQspDMMOSTMCJMykoRKTJQpkwoZJJ5mU6BEKG"
       "ZwoUCyTChyFJwpMoESYYUMJKBSUnQ"
       "ImaZSUmZgRAlCYWGwobAiFCIEQocwkQoTDTKKTf/"
       "+KUIAqRMDnoNFwtQCTMG0AQ5AYLmKx69QAlEF9e44Uy+vQAIYUJTM0iFOcKG"
       "ZDDJJyT6FyIUyTIUMKEMkKFJppoaYRCYZhhkhQmHMiHSXOEySQoHAyUkYYhZIhShEMpDDgY"
       "cMh5m8pQsMzIYFDJkoUzSnyeSSFCT"
       "AoZ5oUoVOhQ5DIZCkMoFlMpToWUmYFJDhJks+"
       "hEkThwJSBQnAoYUCmGlJEpKaSZkJJhhQlMzSIU5woZkMMknJPoXIhTJMhQwoQyQ"
       "oUmmmhphEJhmGGSFCYcyIdJc4TJJCgcDJSRhiFkiFKEQykMOBhwyHmbylCwzMhgUMmShTNK"
       "fJ5JIUJMChnmhShU6FDkMhkKQygWU"
       "ylOhZSZgUkOEmSz6ESROHAlIFCcChhQKYaUkSkppJmQkmGFCUzNIhTnChmQwySck+"
       "hciFMkyFDChDJChSaaaGmEQmGYYZIUJhzIh"
       "0lzhMkkKBwMlJGGIWSIUoRDKQw4GHDIeZvKULDMyGBAwXP/4ZQgDf7BOAgL/"
       "QPyD+eH3bvU881zx3eYw+oKC1bak6hWdMcLrvoMA"
       "RY6ckIRhiBDDCCGMzJrHhVFoehaPSxYkNA0DECGECMExsT791O5ylPR49kaCYZgjAiBiCEI"
       "iRi48FcpSnV3/szIJgwA3RQ=="},
      {"audio/mpeg",
       "SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYzLjEuMTAyAAAAAAAAAAAAAAD/"
       "80jEABx4jmwVWDAAJVr1TqnVOqdU6p13sTa+sIiY"
       "XIToaOATm2JzibSmgRgAWYLwKCMQciHJYTJgMBgMLJpg4CAIAg6Jwf5R050+c5fznL+"
       "7p92UBMHz6w+CAYlAGD75MEDmXf3cuD4P"
       "g+HwQBAEAQAYPg+D4fBAEAQckTg+IAkggQBoEGBYHb5/mDIVAQH/"
       "80jEESCh9mwtnaAAnQyAPoOmIxPmuyVGDRVGxB6mEYvHDIwg"
       "YuCBoB4GGFgYpiCgsnAMliAaDF0NmC0YLQhSP+JREFRyhcwub/yZHNHNJoixFv/"
       "yZIqQEyIsRYx//y6XTIvF5Eul1L//8vF5Eul0"
       "GgqCrP/lgqGi3///9VqqoAAAkgihD+f/9AzpTKC28MD/"
       "80jEERmYdiY33kAAPAUMCUGQwgQFjCCDNMW4705dDBj9lP8MrsuIx1ha"
       "zE0JHMAMP0wcgIzAOABTuVih6AQsoa23Mzm79i/1v/7yd1ev/"
       "eXv5Nbuz7m7f2XEPuqP7u79PVX//9SpQUwkGMgGzNEczduNCqzA"
       "ZQRwwLwItMHTGVDKdP641kshKMGEB4TA1QH/"
       "80jELSPjugQA38RwwMKMDRzBDwTcwO8BIMBQAFTAHwAAMADUzm8kkppt/rXVoZoX"
       "D49Be/9c9Am9TUerVHq19N9Pj1erVyZMUnRt/VoXJtjeurV+D12qSg0Ho9ngsm6e9G2r/"
       "rtj+uvw06jFb3b1gAAR+//krWELpjwA"
       "KKAC5gBgCIYB2A/mA5Abhga4Nib/80jEICEDvg3o/"
       "0SoDtCZRktd40afEM2GE+hGpqysJwdhRmmfRlKF5hcAwQDaAxXbEH8jeF//"
       "euurUyZKiv/5aH2xt9seuuu39Xq9dc2uN6f65M++farV1euT59qa6YLPn2+9Gq3/p6/"
       "XX4OWtTp2FaAAAKOpJRfr/+65bDxQAYMA"
       "vMAAAowHARgUE6YRoab/"
       "80jEHxnQdio3XhgAYr5p5wMh1nuIb8ZBQhxghB5GIkQYCA6DB2AmAQCid6l7/"
       "5KLP7V2pv3fsRenRe3p"
       "65NevTp+9H0L9/qe1U0i71Wq/"
       "ur9iPp6lQSSSSBSAAMrBgwBgVCNEJIL1hzCMBzCkPwACIAA0woFw4eKEsIkZ1jyiYkeCU0Q"
       "DLgH"
       "BAAElgGDgBj/"
       "80jEOivaQmxVnaAALAOKgVAO1gMYKCASAoXBuWK8I+"
       "E8kN3w4oLTA9ATaHLjhHUZE8Rv4pMZYR4M4QEXGYl0pKNj"
       "v8fZFhmCUJ0cZRWiqkv/zYnDI1J8xPlwyRVSXR//zxPl0+XC8aF81Ny4bf/"
       "0A6DgEDwWAiP//l0nAGk4A0nBqg3XElzJDIrKDOs3"
       "UtT/"
       "80jEDRmI3cgN2EgAgoLczAc0FSRVWLJF2nzYCu5rz9R1YVQV1XSVMBJYEgSJnqkIpkqQkqG"
       "NIkUaRImpXFDolBU6DTgaDpUN"
       "rBVwiz3K+Hbf9v/w1W5Qdp/y3//y3/"
       "8NSx4RPgrVTEFNRTQuMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU="},
      {"audio/mp4",
       "AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAAhmcmVlAAAE7G1kYXTcAExhdmM2My4"
       "xLjEwMgACPKtaqgiNRYVVze/fPrqt"
       "SXVSbiROeuUQ9wH/"
       "5juruHursnY3FvG3FuktG6S4tnqeaap3W24ebuNcWzTxl1jHW2fsUQPJ5OByXH//"
       "foKlaq2Ls7LuJaDZrjPb"
       "blWU47E3LE46w2Ksz1xnqzPVmOsNysNysNajY59jn1spVKVSlUpVKVSlUpVKVSlUSUSUSUS"
       "USUSUSUSUSUSUSUSUSUSUSUSUSUSU"
       "SUSUSUSUSUSUSUSUSUSUSVLLLLL9z+"
       "TfJvzW9b1LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLKQWcmxBBZybFEFI"
       "JrQQWgms5BiSa0kFIJrSQUgmxZBKSaUEFIJqQQUgmtRBKSakkFJJqUQSomhJBKSaUkEqJmM"
       "QUkmlPAD0ntrKMuddqGXIq3HSElbr"
       "pG//r//f/ecacXkefG8//i/n8QtxpUfX/9b/2daTWuM5qvj//R/"
       "666uNcarmqduigjBt37Af7dNJHG3RgfiFLd92McxeeeeeS88x"
       "55557RNdD39KI+MZ+"
       "IbaLjJScbJ7suCwhsYLPBvYbGVDAlCilO98p3uad6dSnkznOp76fL5T7B9Po98ubYgHbed+"
       "XNzHRQF0bhsV"
       "IVFHGTo4FN+"
       "84LSkpQreBKbgCMvckaOBJVNwSqYEjb2rLBIzPO8ZkQJEycTDSJCZSJKHpHTSdjSyqN1Rya"
       "WVU3VHJpZWTKRotUmW"
       "mWWmqLVGlDRpBSao0mWrnK2NGkyVVUWmfzfT/"
       "z6et+uGMS1harrlqWkzdSbKiVhZqiXQpFy2iYE/pIWlE44DckpX/6l2/o8GspAV"
       "eQYGGEbrqQtrwkFFII3cUSxfADSYDkXC0dtM9nM9iZ6RbNWUi2aums8xNRrZ5xUCyeSjI0I"
       "m3PU3w4KH2E1eLlQlx4jwAPSfttQ0"
       "orSKtVWpHVZitiOp//f/+fv0y5qR5Sd//5//n8e1qmuK5lb//zf+X+/"
       "xCa4rnWIbdNC4Rt0YH4NJfA6R+GzF6yDADWCx2weaV6RM"
       "5maVOJaZmtTmQkG0SEgwScNhJVZvNpwmmbZCQn+Wx5z1dJrT03ZcoLUFwSV10MAWpr7J/"
       "XcXfZdm/LA4wcANvPSs+J5qU+qn5bVV"
       "1Zfq0+0r81VPyl9VKTSokkqRpnkZ5nZnYXmFHmdpu3r7nZ0rpkmeb7/"
       "nr7uvcOODVtXe5udNeNbE7uxIqE8VHPr+kwRD2FRItuy8"
       "F151++"
       "a8fRRdDf51b0a6ui1s7RJqmmqkomdhqmFGFnkmwm41U6mft8Pt4eTwmlAmTVTXNUzIM18VU"
       "/NwAQKfphpB2oTfhu7XTEPy"
       "//uf7/q40vpnDo3//m1/5fyBLyr8//3vP/"
       "cEkqqTbp6IxAK4ia9+0doXZztbfNePHN1XU7NNLNNLNNLNsIgj0hXZ64l6v5cJ2AGz"
       "LO7PeTRsUCHCRV8FkzE8HcB8nMmk4rDg5NSyZxlFkxCwMIB/"
       "T+zgHrfNYAAcb6PzHi4AAW3Tc9xcAAACe4vB4PB3WAAABGcHg7rd"
       "7rD/9f/+v//X//rwdP6f0/p/"
       "TwdP5+MJQpRF01SnrHQxI5NnffsW++"
       "yrq2K2qexU9ip7FT09PYqenp6enp6enp6enmzZs2bNmzZs"
       "2bGmxpsaNGsccccccccceAEYgbRwAAADDm1vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAPoA"
       "AAAyAAAEAAAEAAAAAAAAAAAAAAAAB"
       "AAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
       "AAAAAAAAAAAIAAAI5dHJhawAAAFx0"
       "a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAAAyAAAAAAAAAAAAAAAABAQAAAAABAAAAAAAAAAA"
       "AAAAAAAAAAQAAAAAAAAAAAAAAAAAA"
       "QAAAAAAAAAAAAAAAAAAAJGVkdHMAAAAcZWxzdAAAAAAAAAABAAAMgAAABAAAAQAAAAABsW1"
       "kaWEAAAAgbWRoZAAAAAAAAAAAAAAA"
       "AAAAPoAAABCAVcQAAAAAAC1oZGxyAAAAAAAAAABzb3VuAAAAAAAAAAAAAAAAU291bmRIYW5"
       "kbGVyAAAAAVxtaW5mAAAAEHNtaGQA"
       "AAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAASBzdGJsAAA"
       "AanN0c2QAAAAAAAAAAQAAAFptcDRh"
       "AAAAAAAAAAEAAAAAAAAAAAABABAAAAAAPoAAAAAAADZlc2RzAAAAAAOAgIAlAAEABICAgBd"
       "AFQAAAAAAlDMAAJQzBYCAgAUUCFbl"
       "AAaAgIABAgAAACBzdHRzAAAAAAAAAAIAAAAEAAAEAAAAAAEAAACAAAAAHHN0c2MAAAAAAAA"
       "AAQAAAAEAAAAFAAAAAQAAAChzdHN6"
       "AAAAAAAAAAAAAAAFAAABOgAAAYIAAAEjAAABAAAAAAUAAAAUc3RjbwAAAAAAAAABAAAALAA"
       "AABpzZ3BkAQAAAHJvbGwAAAACAAAA"
       "Af//"
       "AAAAHHNiZ3AAAAAAcm9sbAAAAAEAAAAFAAAAAQAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWh"
       "kbHIAAAAAAAAAAG1kaXJhcHBs"
       "AAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDI"
       "="},
      {"audio/ogg",
       "T2dnUwACAAAAAAAAAAD51gC9AAAAAPcteUIBE09wdXNIZWFkAQE4AYA+"
       "AAAAAABPZ2dTAAAAAAAAAAAAAPnWAL0BAAAAE1EcOwE8"
       "T3B1c1RhZ3MMAAAATGF2ZjYzLjEuMTAyAQAAABwAAABlbmNvZGVyPUxhdmM2My4xLjEwMiB"
       "saWJvcHVzT2dnUwAEuCYAAAAAAAD5"
       "1gC9AgAAAOaUz9ILWTkzLzYxODIzMxxIgaby87FxvQAAAmKd2ZCV44WINJetOpTEhxiDlcY"
       "3i1ViiGqiJuay+GyspBU7xPrBrv46"
       "Dve1DCNMXkHhTBzBDa2B9RqFsuB8skL52uoXbM5jUbq5qrK3KEic1kHn/JVNTo8X/"
       "4fAarhGWYNwj7qrmZ32ERcfZ/AZKyLTi8B0"
       "doOiuxQ3r6j5/"
       "sbI83iGilcjQEiZwl9zLdIzVGDHPh8G8rqNW856YJgGqCyfwxpK5lzwXPblgD29zUgq9tmM"
       "+SlrWF1swEiZwl9z"
       "LdIxSRA/VYtJdEJXIvX2rB9J8dnXjwTQ5RISpnqr/"
       "ishikPehW5auZ+ASJnCX3Mt0jEzsmPRyiPo8PXudtzd7MBron9h6+I3wxZM"
       "T4SKoI6XVh+"
       "WY1NrksVA7AZ5LvLFSJmdcrCTuovBNlIDnxYgPma2vpoqubIYYot1ZKAjY5FJS42bQxINUr"
       "RlqM0mSHMegEiZSh9z"
       "LdIxSi8+QWpW3PmL/inVSFXny0pdBSaQDPKU8/"
       "i7Yyr4QkPpfV6lFM2X7EKzxBSb6FBwSJlKH3Mt0jM6RVO/GTAm3fYp3a9uKCa0"
       "ermdAVF4iMUPSmiGdZUKgbfEY3XZAk3Aq1lImUofcy3SLe3XvWID3aDx/"
       "E8N+9peOND0GnH+u3zzCM9/WnSWY7VMJs4140ny0Z1W"
       "7FxImUofdZz8RdDFV7Sjrl/"
       "bAvVkLEhruXKxUzAdJsjwRpLvjzzNMr3pvycq7eskpPiqdUBIBYyF8BHm4vWHEvmqI5do4B"
       "aBHFXp"
       "Z4u8YjKA"},
  };
  for (const auto& [type, encoded] : sources) {
    auto decoded = base::Base64Decode(encoded);
    ASSERT_TRUE(decoded.has_value());
    const auto original = *decoded;
    auto result = InspectAudio(*decoded, std::string(type));
    ASSERT_TRUE(result.failure.empty()) << type << ": " << result.failure;
    ASSERT_TRUE(result.outputs.empty());
    const auto* audio = result.report.FindDict("audio");
    ASSERT_TRUE(audio);
    EXPECT_GT(audio->FindDouble("decodedFrames").value_or(0), 0);
    EXPECT_GT(audio->FindDouble("durationSeconds").value_or(0), 0.1);
    EXPECT_LT(audio->FindDouble("durationSeconds").value_or(1), 0.5);
    EXPECT_EQ(audio->FindInt("channels"), 1);
    EXPECT_TRUE(audio->FindBool("complete").value_or(false));
    EXPECT_EQ(*decoded, original);
    EXPECT_FALSE(InspectAudio(*decoded, "audio/wav").failure.empty());
    decoded->resize(decoded->size() - 3);
    EXPECT_FALSE(InspectAudio(*decoded, std::string(type)).failure.empty())
        << type;
  }
}
}  // namespace
}  // namespace aux::document
