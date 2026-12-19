import CryptoKit
import Darwin
import Foundation
import Synchronization

/// Which post-quantum service root this build trusts for which of Aux's addresses. A record with a root is pinned from the
/// build: every request to it goes through the channel from the first, with no plain fallback. A record without one, or an
/// address under no record, keeps the plain connection.
public struct RemoteServiceTrust: Sendable {
    public struct Record: Sendable {
        let base: String
        let root: MLDSA65.PublicKey?
        let minimumEpoch: UInt64

        /// `root` is the base64url SPKI of the ML-DSA-65 service root, or nil before one exists for the address.
        public init(base: String, root: String?, minimumEpoch: UInt64 = 1) throws {
            guard let url = URL(string: base) else { throw RemoteServiceWire.Malformed() }
            self.base = try RemoteServiceTrust.canonical(url)
            self.root = try root.map { try RemoteServiceWire.mlDsaKey(spki: RemoteServiceWire.decode64($0)) }
            self.minimumEpoch = max(1, minimumEpoch)
        }
    }

    let records: [Record]
    public init(_ records: [Record]) { self.records = records }

    /// Aux's own addresses, exactly as the monorepo's packages/service-channel/roots.ts sets them for every client it
    /// builds: a Release build stops unless they match and production is pinned (tools/check-service-roots.sh). Keep each
    /// record on its own line in this form, which that check reads.
    public static let build = RemoteServiceTrust([
        try! Record(base: "https://api.withaux.com", root: "MIIHsjALBglghkgBZQMEAxIDggehAHUpyedfZJ4LhKNVamvxUAmnRTv5oDmFhcuNFv9BeA9tjVstv-jpbgNnJ0pOC-Y7WjJLAZ3-AzcQJSAjEaPWA1lmjckfzmi0DBljvkEDCd9wBvi3bW-En4kiIxQleifV620fovS6RD58yn9SQzP2xHwTESkzU8w-WCImvrdrM8_PbwO8UNtLYfhM4UamIpbAGmjx68Ma689s3qlMLAgmpGlVWMQ09FEf3reYTisSJRgT_MPDrPOgEYzoXgQcZYz-P_TeVVf6yW-mVjNtzkndR1INHGGhyGQDSc37-Q9buE_o1mmKufVIbjjNBM24djooLjyV60OVOn4FaYDpaTraWbO_VHFMdU3DrcNxH1bT2rtjSwxVYoEdNvWg_uaQU32skqG9MpnQjx41yziL0qcCoVzmSyELeD5kjBESVsv-rUYCCPE8FiAVahgjAxwbPbICSN52und6oemQpb3ANaOP5riK5cJTAH3y1KFDbRK0XV7yrYgLj0OpRmYXS7DOrgbi4EgW9ZzYxKrp7k8pZI8hHNgJbKz7FvB7xoPJDXb6JtxUgl8Oy45Q0NyiSevxot5cJsETWqeP1DlJr8Hzq3viv1AarFnH0kLzVGQK-GC4EiTX9XpxzH-xhBv_VdeYjwbMRc49xvV4kWyEMYyBJnELXngT4LaSMExNUqzcFpeCHg7wP4e0fuqI9LcNCuqdrF9dju9We2_wtTKlmtdKOE56uPE9K8fZVCnOLO5df9KEcap8MzGLOtac1Y7l95rc22UjyFyephntwZe3OeaPAVrD_FqhDywajIKwzq-TEyrCO70_Bg-FQrMP2kkywDW3mgtm4Jo7kbBvAN95E9M7nGhxIKu378IOYWBAROIlPGN_fK8F49L-ca_VXDvkJPOc7eRyMDDc6HRQ07ygKXBThAeW-KfrPIJP55RO4X-s6twoGr7eN8fpV_JKG9i9a6xlGGpMLvbmm1JLtA2c-TjKesafzYUAgrpUeKSsMUeT6kWVDHMxsKNa155zEnkuIxJZHmtFrxlY0WRgrHjdHaM01l_7jX0tiKSfHdqVCRzPsBUtQA9njMkIH77uc7aetfYto-eMJPhFZoJ6N1wOwNvRtRZ6J2QkAYHV7AKkrBFYyh5V7XTXzqnGGYHE0CgTZah4glpejO7pkwqYcH_N_MmdBxZ6BZ0_M-IB9J-eGFJRj1kCTjqpfnAUWkje-Oy2iLHHP3H8zv3l9eBki6Vx5N6nmezV2tbFs1k4iLIttRmI3N1os0-R8MrupsWlRESqt13kkiV3ER-QZaYJMMAdjLBdgueAxYUHPiy-N9LEzykEW7vxNYEUlGqU-h4Tjp_sAn-m5AN7wxwu7r_FYJGOfiN1r0lSEEcaMgfh1_pK_G6dJInTByTtKCadycLfYaw_t1fTd0tAVSxKxeOhdyukFQzR5FV9-fRnVlQ1Ha5FUDwx7iOmy9iXxPJoHHGhViu7Poj4J1V0smozlmbsEmlQD5k8WBDdb1EeqeLvTcOFyKguayGZX_mXnRJxtnkU8e9tbzpGknjDWQfGDTC2-ilurTk2lv16FTCQ_AoF06ujyixh9FLnQR9xdY-n_rhu5SxKjD-O7jTA_V0f2ZD2oUnGFpK2IkCAUwhIjb7s_pq_qrEd4ud7FVcKDwErCFHVSemDY42Z11V3PRVzSGYILGO-yKWg1-vE0A8Yc8KyV5kF7Bx6IQhrFv7sNmCVqjBSa8dg3VIZhWFx25cS31rEtq62TfnokepS6qWfuCAyO_pK0yk1h6W7g9HU5FKDxW5t33n42jnzWXgo5N8oEIhXRV4EN05CaaQVur3FxOHFzHd76NoCbAx3ibnaVH2PNlJ9K6U2CXtZmtuCBslLvrcszxQhzlu3-ipaySUqmj8hukdOBmSq4Hq7mVexXiYESdGKVAoURtts5DwySpwiDyCZo16HLIoScNnEE9CmmAwOxDTnqlKC5Bez2_StEuC2Iv21FO0aUg4ai8n91AW78hwcyn-OUnxoNagjJjuSrM9Yl8utwpDRxKkuptxFXCZLik36SsNmSAhxaRQorwuFWYJmNGvQWSoZl1z8UzCuLr2gRDGTNqF17pueBTbnAWabQyQOzuhmWkw-5P3q7pMLMcP3qLN8TeIUDpAmP4ERsXWnEjp_QBA75ZGHnBfv5KulxVlQNxINkZGSZWlZ0ppwpmlTYhfixU72LMWUGhJ8Yf_JouRhSdTlY0gILSGHJMd4vQnsm9B1Bo-bg7HbGQ18KF3geY7BTm296ghcxgdCNboQOR2EjKEfoVVi4lc_AC-0i0TX48CVd8fUVruaWNABXpiKKtOp9f4HSIA3EJUjEZt4dznLVwK20M6geJnKWSa-PrAkNuCSOXTULXbYHuYxtrdPvt7DFzSZT2RdJE5YXFfa66tP11WbW1tHc8_BQLQtKrKdCAH5HUZHh0xw1EOrO2P1-9FVg-SVtnV0aRyZL48xZPdJK5KeQqish4IJqEp-ssJEktzkOMdGv4t3p6gCRrjlxefKydvLBop7oKQ1hErWloj9X0Ay4TECf669qLUMGzVX8ntexm-rmFFOkvj2uu4dNDFmx_LLHCh4e-Bth-SqLpPebfAK8xTY5mDq"),
        try! Record(base: "https://relay.withaux.com", root: "MIIHsjALBglghkgBZQMEAxIDggehAHUpyedfZJ4LhKNVamvxUAmnRTv5oDmFhcuNFv9BeA9tjVstv-jpbgNnJ0pOC-Y7WjJLAZ3-AzcQJSAjEaPWA1lmjckfzmi0DBljvkEDCd9wBvi3bW-En4kiIxQleifV620fovS6RD58yn9SQzP2xHwTESkzU8w-WCImvrdrM8_PbwO8UNtLYfhM4UamIpbAGmjx68Ma689s3qlMLAgmpGlVWMQ09FEf3reYTisSJRgT_MPDrPOgEYzoXgQcZYz-P_TeVVf6yW-mVjNtzkndR1INHGGhyGQDSc37-Q9buE_o1mmKufVIbjjNBM24djooLjyV60OVOn4FaYDpaTraWbO_VHFMdU3DrcNxH1bT2rtjSwxVYoEdNvWg_uaQU32skqG9MpnQjx41yziL0qcCoVzmSyELeD5kjBESVsv-rUYCCPE8FiAVahgjAxwbPbICSN52und6oemQpb3ANaOP5riK5cJTAH3y1KFDbRK0XV7yrYgLj0OpRmYXS7DOrgbi4EgW9ZzYxKrp7k8pZI8hHNgJbKz7FvB7xoPJDXb6JtxUgl8Oy45Q0NyiSevxot5cJsETWqeP1DlJr8Hzq3viv1AarFnH0kLzVGQK-GC4EiTX9XpxzH-xhBv_VdeYjwbMRc49xvV4kWyEMYyBJnELXngT4LaSMExNUqzcFpeCHg7wP4e0fuqI9LcNCuqdrF9dju9We2_wtTKlmtdKOE56uPE9K8fZVCnOLO5df9KEcap8MzGLOtac1Y7l95rc22UjyFyephntwZe3OeaPAVrD_FqhDywajIKwzq-TEyrCO70_Bg-FQrMP2kkywDW3mgtm4Jo7kbBvAN95E9M7nGhxIKu378IOYWBAROIlPGN_fK8F49L-ca_VXDvkJPOc7eRyMDDc6HRQ07ygKXBThAeW-KfrPIJP55RO4X-s6twoGr7eN8fpV_JKG9i9a6xlGGpMLvbmm1JLtA2c-TjKesafzYUAgrpUeKSsMUeT6kWVDHMxsKNa155zEnkuIxJZHmtFrxlY0WRgrHjdHaM01l_7jX0tiKSfHdqVCRzPsBUtQA9njMkIH77uc7aetfYto-eMJPhFZoJ6N1wOwNvRtRZ6J2QkAYHV7AKkrBFYyh5V7XTXzqnGGYHE0CgTZah4glpejO7pkwqYcH_N_MmdBxZ6BZ0_M-IB9J-eGFJRj1kCTjqpfnAUWkje-Oy2iLHHP3H8zv3l9eBki6Vx5N6nmezV2tbFs1k4iLIttRmI3N1os0-R8MrupsWlRESqt13kkiV3ER-QZaYJMMAdjLBdgueAxYUHPiy-N9LEzykEW7vxNYEUlGqU-h4Tjp_sAn-m5AN7wxwu7r_FYJGOfiN1r0lSEEcaMgfh1_pK_G6dJInTByTtKCadycLfYaw_t1fTd0tAVSxKxeOhdyukFQzR5FV9-fRnVlQ1Ha5FUDwx7iOmy9iXxPJoHHGhViu7Poj4J1V0smozlmbsEmlQD5k8WBDdb1EeqeLvTcOFyKguayGZX_mXnRJxtnkU8e9tbzpGknjDWQfGDTC2-ilurTk2lv16FTCQ_AoF06ujyixh9FLnQR9xdY-n_rhu5SxKjD-O7jTA_V0f2ZD2oUnGFpK2IkCAUwhIjb7s_pq_qrEd4ud7FVcKDwErCFHVSemDY42Z11V3PRVzSGYILGO-yKWg1-vE0A8Yc8KyV5kF7Bx6IQhrFv7sNmCVqjBSa8dg3VIZhWFx25cS31rEtq62TfnokepS6qWfuCAyO_pK0yk1h6W7g9HU5FKDxW5t33n42jnzWXgo5N8oEIhXRV4EN05CaaQVur3FxOHFzHd76NoCbAx3ibnaVH2PNlJ9K6U2CXtZmtuCBslLvrcszxQhzlu3-ipaySUqmj8hukdOBmSq4Hq7mVexXiYESdGKVAoURtts5DwySpwiDyCZo16HLIoScNnEE9CmmAwOxDTnqlKC5Bez2_StEuC2Iv21FO0aUg4ai8n91AW78hwcyn-OUnxoNagjJjuSrM9Yl8utwpDRxKkuptxFXCZLik36SsNmSAhxaRQorwuFWYJmNGvQWSoZl1z8UzCuLr2gRDGTNqF17pueBTbnAWabQyQOzuhmWkw-5P3q7pMLMcP3qLN8TeIUDpAmP4ERsXWnEjp_QBA75ZGHnBfv5KulxVlQNxINkZGSZWlZ0ppwpmlTYhfixU72LMWUGhJ8Yf_JouRhSdTlY0gILSGHJMd4vQnsm9B1Bo-bg7HbGQ18KF3geY7BTm296ghcxgdCNboQOR2EjKEfoVVi4lc_AC-0i0TX48CVd8fUVruaWNABXpiKKtOp9f4HSIA3EJUjEZt4dznLVwK20M6geJnKWSa-PrAkNuCSOXTULXbYHuYxtrdPvt7DFzSZT2RdJE5YXFfa66tP11WbW1tHc8_BQLQtKrKdCAH5HUZHh0xw1EOrO2P1-9FVg-SVtnV0aRyZL48xZPdJK5KeQqish4IJqEp-ssJEktzkOMdGv4t3p6gCRrjlxefKydvLBop7oKQ1hErWloj9X0Ay4TECf669qLUMGzVX8ntexm-rmFFOkvj2uu4dNDFmx_LLHCh4e-Bth-SqLpPebfAK8xTY5mDq"),
        try! Record(base: "https://dev-cloud.withaux.com", root: "MIIHsjALBglghkgBZQMEAxIDggehAHUpyedfZJ4LhKNVamvxUAmnRTv5oDmFhcuNFv9BeA9tjVstv-jpbgNnJ0pOC-Y7WjJLAZ3-AzcQJSAjEaPWA1lmjckfzmi0DBljvkEDCd9wBvi3bW-En4kiIxQleifV620fovS6RD58yn9SQzP2xHwTESkzU8w-WCImvrdrM8_PbwO8UNtLYfhM4UamIpbAGmjx68Ma689s3qlMLAgmpGlVWMQ09FEf3reYTisSJRgT_MPDrPOgEYzoXgQcZYz-P_TeVVf6yW-mVjNtzkndR1INHGGhyGQDSc37-Q9buE_o1mmKufVIbjjNBM24djooLjyV60OVOn4FaYDpaTraWbO_VHFMdU3DrcNxH1bT2rtjSwxVYoEdNvWg_uaQU32skqG9MpnQjx41yziL0qcCoVzmSyELeD5kjBESVsv-rUYCCPE8FiAVahgjAxwbPbICSN52und6oemQpb3ANaOP5riK5cJTAH3y1KFDbRK0XV7yrYgLj0OpRmYXS7DOrgbi4EgW9ZzYxKrp7k8pZI8hHNgJbKz7FvB7xoPJDXb6JtxUgl8Oy45Q0NyiSevxot5cJsETWqeP1DlJr8Hzq3viv1AarFnH0kLzVGQK-GC4EiTX9XpxzH-xhBv_VdeYjwbMRc49xvV4kWyEMYyBJnELXngT4LaSMExNUqzcFpeCHg7wP4e0fuqI9LcNCuqdrF9dju9We2_wtTKlmtdKOE56uPE9K8fZVCnOLO5df9KEcap8MzGLOtac1Y7l95rc22UjyFyephntwZe3OeaPAVrD_FqhDywajIKwzq-TEyrCO70_Bg-FQrMP2kkywDW3mgtm4Jo7kbBvAN95E9M7nGhxIKu378IOYWBAROIlPGN_fK8F49L-ca_VXDvkJPOc7eRyMDDc6HRQ07ygKXBThAeW-KfrPIJP55RO4X-s6twoGr7eN8fpV_JKG9i9a6xlGGpMLvbmm1JLtA2c-TjKesafzYUAgrpUeKSsMUeT6kWVDHMxsKNa155zEnkuIxJZHmtFrxlY0WRgrHjdHaM01l_7jX0tiKSfHdqVCRzPsBUtQA9njMkIH77uc7aetfYto-eMJPhFZoJ6N1wOwNvRtRZ6J2QkAYHV7AKkrBFYyh5V7XTXzqnGGYHE0CgTZah4glpejO7pkwqYcH_N_MmdBxZ6BZ0_M-IB9J-eGFJRj1kCTjqpfnAUWkje-Oy2iLHHP3H8zv3l9eBki6Vx5N6nmezV2tbFs1k4iLIttRmI3N1os0-R8MrupsWlRESqt13kkiV3ER-QZaYJMMAdjLBdgueAxYUHPiy-N9LEzykEW7vxNYEUlGqU-h4Tjp_sAn-m5AN7wxwu7r_FYJGOfiN1r0lSEEcaMgfh1_pK_G6dJInTByTtKCadycLfYaw_t1fTd0tAVSxKxeOhdyukFQzR5FV9-fRnVlQ1Ha5FUDwx7iOmy9iXxPJoHHGhViu7Poj4J1V0smozlmbsEmlQD5k8WBDdb1EeqeLvTcOFyKguayGZX_mXnRJxtnkU8e9tbzpGknjDWQfGDTC2-ilurTk2lv16FTCQ_AoF06ujyixh9FLnQR9xdY-n_rhu5SxKjD-O7jTA_V0f2ZD2oUnGFpK2IkCAUwhIjb7s_pq_qrEd4ud7FVcKDwErCFHVSemDY42Z11V3PRVzSGYILGO-yKWg1-vE0A8Yc8KyV5kF7Bx6IQhrFv7sNmCVqjBSa8dg3VIZhWFx25cS31rEtq62TfnokepS6qWfuCAyO_pK0yk1h6W7g9HU5FKDxW5t33n42jnzWXgo5N8oEIhXRV4EN05CaaQVur3FxOHFzHd76NoCbAx3ibnaVH2PNlJ9K6U2CXtZmtuCBslLvrcszxQhzlu3-ipaySUqmj8hukdOBmSq4Hq7mVexXiYESdGKVAoURtts5DwySpwiDyCZo16HLIoScNnEE9CmmAwOxDTnqlKC5Bez2_StEuC2Iv21FO0aUg4ai8n91AW78hwcyn-OUnxoNagjJjuSrM9Yl8utwpDRxKkuptxFXCZLik36SsNmSAhxaRQorwuFWYJmNGvQWSoZl1z8UzCuLr2gRDGTNqF17pueBTbnAWabQyQOzuhmWkw-5P3q7pMLMcP3qLN8TeIUDpAmP4ERsXWnEjp_QBA75ZGHnBfv5KulxVlQNxINkZGSZWlZ0ppwpmlTYhfixU72LMWUGhJ8Yf_JouRhSdTlY0gILSGHJMd4vQnsm9B1Bo-bg7HbGQ18KF3geY7BTm296ghcxgdCNboQOR2EjKEfoVVi4lc_AC-0i0TX48CVd8fUVruaWNABXpiKKtOp9f4HSIA3EJUjEZt4dznLVwK20M6geJnKWSa-PrAkNuCSOXTULXbYHuYxtrdPvt7DFzSZT2RdJE5YXFfa66tP11WbW1tHc8_BQLQtKrKdCAH5HUZHh0xw1EOrO2P1-9FVg-SVtnV0aRyZL48xZPdJK5KeQqish4IJqEp-ssJEktzkOMdGv4t3p6gCRrjlxefKydvLBop7oKQ1hErWloj9X0Ay4TECf669qLUMGzVX8ntexm-rmFFOkvj2uu4dNDFmx_LLHCh4e-Bth-SqLpPebfAK8xTY5mDq"),
    ])

    /// The rooted record a request to `url` falls under (the longest), if any.
    func record(for url: URL) -> Record? {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        parts.scheme = parts.scheme.map { ["ws": "http", "wss": "https"][$0.lowercased()] ?? $0.lowercased() }
        parts.query = nil
        guard let address = parts.url, let href = try? Self.canonical(address) else { return nil }
        return records.filter { href == $0.base || href.hasPrefix($0.base + "/") }.max { $0.base.count < $1.base.count }.flatMap { $0.root == nil ? nil : $0 }
    }

    /// An address as origin and path, without a trailing slash.
    static func canonical(_ url: URL) throws -> String {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), let scheme = parts.scheme?.lowercased(),
              scheme == "https" || scheme == "http", let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.fragment == nil else { throw RemoteServiceWire.Malformed() }
        let port = parts.port.flatMap { $0 == (scheme == "https" ? 443 : 80) ? nil : ":\($0)" } ?? ""
        var path = parts.percentEncodedPath
        while path.hasSuffix("/") { path.removeLast() }
        return "\(scheme)://\(host)\(port)\(path)"
    }
}

/// The highest signer epoch this phone has accepted for an audience: an older signer is refused once a newer one was seen.
protocol RemoteServiceFloor: Sendable {
    func serviceEpoch(_ audience: String) throws -> UInt64
    func raiseServiceEpoch(_ audience: String, to epoch: UInt64) throws
}

extension RemotePairStore: RemoteServiceFloor {
    func serviceEpoch(_ audience: String) throws -> UInt64 {
        guard let bytes = try read("service-epoch:\(audience)") else { return 0 }
        guard bytes.count == 8 else { throw RemoteServiceWire.Malformed() }
        return bytes.reduce(0) { $0 << 8 | UInt64($1) }
    }
    func raiseServiceEpoch(_ audience: String, to epoch: UInt64) throws {
        guard epoch > (try serviceEpoch(audience)) else { return }
        try write(withUnsafeBytes(of: epoch.bigEndian) { Data($0) }, account: "service-epoch:\(audience)")
    }
}

/// The channel for each pinned address this client reaches, made on first use.
final class RemoteServiceChannels: Sendable {
    private let trust: RemoteServiceTrust
    private let floor: any RemoteServiceFloor
    private let session: URLSession
    private let channels = Mutex<[String: RemoteServiceChannel]>([:])

    init(trust: RemoteServiceTrust, floor: any RemoteServiceFloor, session: URLSession) {
        (self.trust, self.floor, self.session) = (trust, floor, session)
    }

    /// The channel a request to `url` must go through, or nil when its address keeps the plain connection.
    func channel(for url: URL) -> RemoteServiceChannel? {
        guard let record = trust.record(for: url), let root = record.root, let audience = URL(string: record.base).flatMap({ try? RemoteServiceWire.audience(of: $0) }) else { return nil }
        return channels.withLock { channels in
            if let channel = channels[record.base] { return channel }
            let channel = RemoteServiceChannel(base: record.base, audience: audience, root: root, minimumEpoch: record.minimumEpoch, floor: floor, session: session)
            channels[record.base] = channel
            return channel
        }
    }
}

/// A relay WebSocket's upgrade sealed in the channel: where it connects, and the check of the relay's first message, its
/// sealed answer to the upgrade. Nothing else is read from the socket, and nothing is sent on it, before that answer is 101.
struct RemoteServiceSocket: Sendable {
    let request: URLRequest
    let session: RemoteServiceChannel.Session
    /// The relay's sealed answer checked, with its header fields (names lowercased) once it is 101.
    let accept: @Sendable (URLSessionWebSocketTask.Message) throws -> [String: String]
}

/// One pinned service address's post-quantum channel (the monorepo's packages/service-channel/client.ts, for this phone).
/// Nothing private leaves before the service's offer verifies against the pinned root: the first request is an anonymous
/// nonce. A session is reused while it is fresh, by requests and socket upgrades alike, and callers that need one at the
/// same moment share one offer; a request the service proves never started (a signed 410) is sent once more on a new
/// session, as is an upgrade the Worker answers 410 (RemoteRelaySocket). Every other failure (no offer or a stripped one, a hiccup at offer or dispatch, a request the Worker
/// can't take, an answer that does not authenticate) is the URLSession error a dropped connection gives, so every caller
/// retries as it always has. Only a service identity that does not verify is refused: `URLError(.serverCertificateUntrusted)`,
/// as an untrusted certificate is, with nothing private sent.
actor RemoteServiceChannel {
    /// A session is reused while it has been used within this long and is younger than `age` (the Worker's limit is longer):
    /// its keys live in the Worker's session object, which Cloudflare may hibernate after 10 s without a request.
    static let idle: Duration = .seconds(8), age: Duration = .seconds(540)
    private static let offerTimeout: TimeInterval = 20

    /// What URLSession sends when a request names no user agent (`Aux/<build> CFNetwork/<version> Darwin/<version>`), so a
    /// sealed request reads to the service as the plain one did: a token refresh is matched to its retry by it.
    static let userAgent: String = {
        let app = Bundle.main.infoDictionary, network = Bundle(identifier: "com.apple.CFNetwork")?.infoDictionary
        var system = utsname()
        uname(&system)
        let darwin = withUnsafeBytes(of: system.release) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        let name = (app?["CFBundleName"] as? String ?? ProcessInfo.processInfo.processName)
            .addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(["/"])) ?? ""
        let product = (app?["CFBundleVersion"] as? String).map { "\(name)/\($0)" } ?? "\(name) (unknown version)"
        return "\(product) CFNetwork/\(network?["CFBundleVersion"] as? String ?? "") Darwin/\(darwin)"
    }()

    final class Session: Sendable {
        let offerID: Data
        let keys: RemoteServiceWire.SessionKeys
        let ciphertext: Data
        private let state: Mutex<(established: Bool, created: ContinuousClock.Instant, used: ContinuousClock.Instant)>

        init(offerID: Data, keys: RemoteServiceWire.SessionKeys, ciphertext: Data) {
            (self.offerID, self.keys, self.ciphertext) = (offerID, keys, ciphertext)
            state = Mutex((false, .now, .now))
        }
        var established: Bool { state.withLock { $0.established } }
        var fresh: Bool { state.withLock { .now - $0.used < RemoteServiceChannel.idle && .now - $0.created < RemoteServiceChannel.age } }
        func used() { state.withLock { $0.used = .now } }
        func answered() { state.withLock { $0.established = true; $0.used = .now } }
    }
    private struct Unstarted: Error { let session: Session }

    let base: String
    let audience: String
    private let root: MLDSA65.PublicKey
    private let minimumEpoch: UInt64
    private let floor: any RemoteServiceFloor
    private let transport: URLSession
    private var current: Task<Session, any Error>?

    init(base: String, audience: String, root: MLDSA65.PublicKey, minimumEpoch: UInt64, floor: any RemoteServiceFloor, session: URLSession) {
        (self.base, self.audience, self.root, self.minimumEpoch, self.floor, transport) = (base, audience, root, minimumEpoch, floor, session)
    }

    // MARK: Requests

    /// `request`, sealed: its answer as URLSession would give it, decoded.
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url else { throw URLError(.badURL) }
        let head = try RemoteServiceWire.requestHead(method: request.httpMethod ?? "GET", target: target(url),
                                                     headers: headers(request), length: request.httpBody?.count ?? 0)
        return try await asConnection {
            do {
                return try await exchange(url, head: head, body: request.httpBody ?? Data(), timeout: request.timeoutInterval, replacing: nil)
            } catch let unstarted as Unstarted {
                return try await exchange(url, head: head, body: request.httpBody ?? Data(), timeout: request.timeoutInterval, replacing: unstarted.session)
            }
        }
    }

    /// `work`'s failure as a connection's: a URLSession error as it came, the caller's cancellation as its own, anything else
    /// of the channel's a lost connection.
    private func asConnection<T>(_ work: () async throws -> T) async throws -> T {
        do { return try await work() } catch let error as URLError {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw URLError(.networkConnectionLost)
        }
    }

    private func exchange(_ url: URL, head: Data, body: Data, timeout: TimeInterval, replacing spent: Session?) async throws -> (Data, HTTPURLResponse) {
        let used = try await session(replacing: spent), requestID = Self.random(RemoteServiceWire.idBytes)
        let sealed = try RemoteServiceWire.sealMessage(RemoteServiceWire.messageKey(used.keys, requestID: requestID, .request), head: head, body: body)
        var dispatch = outer("pq/dispatch", timeout: timeout)
        dispatch.httpMethod = "POST"
        dispatch.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        dispatch.setValue(used.offerID.base64URL, forHTTPHeaderField: "x-aux-pq-session")
        dispatch.httpBody = RemoteServiceWire.dispatchPrefix(requestID: requestID, ciphertext: used.established ? nil : used.ciphertext) + sealed
        used.used()
        let data: Data, response: URLResponse
        do { (data, response) = try await transport.data(for: dispatch) } catch {
            discard(used)
            throw error
        }
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200:
            do {
                let (reply, body) = try RemoteServiceWire.openResponse(RemoteServiceWire.messageKey(used.keys, requestID: requestID, .response), data)
                used.answered()
                // As URLSession gives an answer: decoded, its content-encoding kept, its length when the body is as sent.
                var fields = Dictionary(reply.headers.map { ($0.name, $0.value) }, uniquingKeysWith: { first, _ in first })
                if let length = reply.length { fields["content-length"] = String(length) }
                guard let answer = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: fields) else { throw URLError(.networkConnectionLost) }
                return (fields["content-encoding"] == "gzip" ? try RemoteServiceWire.gunzip(body) : body, answer)
            } catch {
                discard(used)
                throw URLError(.networkConnectionLost)
            }
        case 410:
            discard(used)
            if let proof = try? RemoteServiceWire.Bundle(decoding: data),
               RemoteServiceWire.verifyUnstarted(root: root, proof, audience: audience, offerID: used.offerID, requestID: requestID,
                                                 minimumEpoch: try epochFloor(), now: Self.now) { throw Unstarted(session: used) }
            throw URLError(.networkConnectionLost)
        default:
            discard(used)
            throw URLError(.networkConnectionLost)
        }
    }

    // MARK: Sockets

    /// A WebSocket upgrade to `request`'s relay path with its headers (the bearer among them) sealed in the upgrade itself,
    /// on the current session while it is fresh. The Worker marks every upgrade started before its keys leave, so a session
    /// shared with requests and other sockets never lets one run twice; `replacing` a session the Worker lost (an upgrade
    /// answered 410, which only a session without keys gets) takes a new one.
    func socket(_ request: URLRequest, replacing spent: RemoteServiceSocket? = nil) async throws -> RemoteServiceSocket {
        try await asConnection { try await sealedSocket(request, replacing: spent?.session) }
    }

    private func sealedSocket(_ request: URLRequest, replacing spent: Session?) async throws -> RemoteServiceSocket {
        guard let url = request.url else { throw URLError(.badURL) }
        let used = try await session(replacing: spent), requestID = Self.random(RemoteServiceWire.idBytes)
        let key = RemoteServiceWire.messageKey(used.keys, requestID: requestID, .request)
        let head = try RemoteServiceWire.requestHead(method: "GET", target: target(url), headers: headers(request), length: 0)
        let sealed = RemoteServiceWire.dispatchPrefix(requestID: requestID, ciphertext: used.established ? nil : used.ciphertext)
            + (try RemoteServiceWire.sealFrame(key, sequence: 0, .head, head)) + (try RemoteServiceWire.sealFrame(key, sequence: 1, .end, Data(count: 8)))
        var upgrade = outer("pq/socket", timeout: request.timeoutInterval)
        upgrade.url = upgrade.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }.flatMap { parts in
            var parts = parts
            parts.scheme = parts.scheme == "http" ? "ws" : "wss"
            return parts.url
        }
        upgrade.setValue(used.offerID.base64URL, forHTTPHeaderField: "x-aux-pq-session")
        upgrade.setValue(sealed.base64URL, forHTTPHeaderField: "x-aux-pq-request")
        used.used()
        let answer = RemoteServiceWire.messageKey(used.keys, requestID: requestID, .response)
        return RemoteServiceSocket(request: upgrade, session: used, accept: { first in
            let text: Data
            switch first {
            case .string(let string): text = Data(string.utf8)
            case .data(let data): text = data
            @unknown default: throw URLError(.networkConnectionLost)
            }
            guard let reply = try? RemoteServiceWire.socketAnswer(text, answer) else { throw URLError(.networkConnectionLost) }
            // The relay refused the upgrade, as a plain one is refused before it opens.
            used.answered()
            guard reply.status == 101 else { throw URLError(.badServerResponse) }
            return Dictionary(reply.headers.map { ($0.name.lowercased(), $0.value) }, uniquingKeysWith: { first, _ in first })
        })
    }

    // MARK: Sessions

    /// Makes a session ready before the first request needs one: that request, and any that come meanwhile, use it.
    func prewarm() async {
        _ = try? await session()
    }

    /// The current session while it is fresh and isn't `spent`, else a new one; callers that ask while one is being made
    /// wait for it, so concurrent first calls share one offer. A failed handshake is not kept.
    private func session(replacing spent: Session? = nil) async throws -> Session {
        while let pending = current {
            let held = try await pending.value
            if held !== spent, held.fresh { return held }
            if current == pending { current = nil }
        }
        let made = Task { try await handshake() }
        current = made
        do {
            let session = try await made.value
            try Task.checkCancellation()
            return session
        } catch {
            if current == made, (try? await made.value) == nil { current = nil }
            throw error
        }
    }

    private func discard(_ spent: Session) {
        guard let current else { return }
        Task {
            if let held = try? await current.value, held === spent, self.current == current { self.current = nil }
        }
    }

    /// An anonymous nonce out, a signed offer back, verified against the pinned root before anything private is sent.
    private func handshake() async throws -> Session {
        let nonce = Self.random(RemoteServiceWire.nonceBytes)
        var ask = outer("pq/offer", timeout: Self.offerTimeout)
        ask.url = ask.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }.flatMap { parts in
            var parts = parts
            parts.percentEncodedQuery = "nonce=\(nonce.base64URL)"
            return parts.url
        }
        let (data, response) = try await transport.data(for: ask)
        // A service that offers no channel (one deployed before it) is not reached: this address is pinned from the build.
        guard let http = response as? HTTPURLResponse, http.statusCode == 200, http.value(forHTTPHeaderField: "Content-Type") == "application/octet-stream",
              let bundle = try? RemoteServiceWire.Bundle(decoding: data) else { throw URLError(.networkConnectionLost) }
        let offer: RemoteServiceWire.Offer
        do {
            offer = try RemoteServiceWire.verifyOffer(root: root, bundle, audience: audience, clientNonce: nonce, minimumEpoch: try epochFloor(), now: Self.now)
        } catch is RemoteServiceWire.Untrusted { throw URLError(.serverCertificateUntrusted) }
        try floor.raiseServiceEpoch(audience, to: offer.epoch)
        let encapsulated = try RemoteServiceWire.mlKemKey(spki: offer.kemSPKI).encapsulate()
        return Session(offerID: offer.offerID, keys: RemoteServiceWire.session(secret: encapsulated.sharedSecret, offer: bundle.signed, ciphertext: encapsulated.encapsulated),
                       ciphertext: encapsulated.encapsulated)
    }

    private func epochFloor() throws -> UInt64 { max(minimumEpoch, try floor.serviceEpoch(audience)) }

    // MARK: Parts

    /// A request to the channel's own path: no cookie, no credential, nothing cached.
    private func outer(_ path: String, timeout: TimeInterval) -> URLRequest {
        var request = URLRequest(url: URL(string: "\(base)/\(path)")!, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        request.httpShouldHandleCookies = false
        return request
    }

    private func target(_ url: URL) throws -> String {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.fragment == nil, parts.user == nil else { throw URLError(.badURL) }
        return parts.percentEncodedPath + (parts.percentEncodedQuery.map { "?\($0)" } ?? "")
    }

    /// The request's fields, with what URLSession adds to a request that names none.
    private func headers(_ request: URLRequest) -> RemoteServiceWire.Headers {
        var fields = request.allHTTPHeaderFields ?? [:]
        for (name, value) in ["Accept": "*/*", "User-Agent": Self.userAgent, "Accept-Encoding": "gzip"] where request.value(forHTTPHeaderField: name) == nil {
            fields[name] = value
        }
        return RemoteServiceWire.headers(fields)
    }

    private static var now: UInt64 { UInt64(Date().timeIntervalSince1970 * 1000) }
    private static func random(_ count: Int) -> Data { Data((0..<count).map { _ in UInt8.random(in: 0...255) }) }
}

/// A WebSocket to Aux's relay. Through a pinned address its upgrade is sealed in the channel, and it opens once the relay's
/// sealed answer authenticates: until then sends and receives wait, and a failure on the way is the socket's own, as a
/// connection that dropped would give it.
final class RemoteRelaySocket: Sendable {
    private final class State: Sendable {
        let value = Mutex<(task: URLSessionWebSocketTask?, closed: Bool, headers: [String: String]?)>((nil, false, nil))
        func withLock<T>(_ body: (inout (task: URLSessionWebSocketTask?, closed: Bool, headers: [String: String]?)) -> T) -> T { value.withLock { body(&$0) } }
    }
    private let state = State()
    private let opening: Task<URLSessionWebSocketTask, any Error>

    init(request: URLRequest, session: URLSession, channel: RemoteServiceChannel?, maximumMessageSize: Int) {
        func start(_ request: URLRequest) -> URLSessionWebSocketTask {
            let task = session.webSocketTask(with: request)
            task.maximumMessageSize = maximumMessageSize
            return task
        }
        guard let channel else {
            let task = start(request)
            state.withLock { $0.task = task }
            task.resume()
            opening = Task { task }
            return
        }
        opening = Task { [state] in
            var sealed = try await channel.socket(request), retried = false
            while true {
                let task = start(sealed.request)
                guard state.withLock({ $0.task = task; return !$0.closed }) else {
                    task.cancel(with: .normalClosure, reason: nil)
                    throw CancellationError()
                }
                task.resume()
                let first: URLSessionWebSocketTask.Message
                do { first = try await task.receive() } catch {
                    // The Worker lost the session's keys (it answers 410 only then, before anything ran): once more on a new one.
                    guard !retried, (task.response as? HTTPURLResponse)?.statusCode == 410 else { throw error }
                    sealed = try await channel.socket(request, replacing: sealed)
                    retried = true
                    continue
                }
                let headers = try sealed.accept(first)
                state.withLock { $0.headers = headers }
                return task
            }
        }
    }

    /// What the relay said it takes from a client (`aux-relay-features`) in its sealed answer to the upgrade, once the
    /// socket is open. A plain socket (an address this build doesn't pin) opens before any answer is read, so it has none.
    func features() async throws -> Set<String> {
        _ = try await opening.value
        let field = state.withLock { $0.headers?["aux-relay-features"] } ?? ""
        return Set(field.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
    }

    /// The socket once it is open.
    func task() async throws -> URLSessionWebSocketTask { try await opening.value }
    /// The socket as far as it got, for its close code and reason.
    var started: URLSessionWebSocketTask? { state.withLock { $0.task } }

    func close() {
        opening.cancel()
        state.withLock { $0.closed = true; return $0.task }?.cancel(with: .normalClosure, reason: nil)
    }
}
