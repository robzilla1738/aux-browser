// Memory-only fresh cohort; not a storage writer.
import Foundation
import CryptoKit

struct FreshFourRowPayloads {
    let metadata: Data
    let signing: Data
    let kem: Data
    let wrappedRoot: Data
}
struct PreparedFreshAuxCohort {
    let targetPayloads: FreshFourRowPayloads // Sensitive: never log or use as a receipt.
    let publicDescriptor: [String:String]
    let targetPayloadHashes: [String:String]
    let sameRootVerified: Bool
    let signingContinuityVerified: Bool
    let persistencePerformed = false
    let absenceProvenanceVerified = false
    let commitAuthorized = false
    fileprivate init(payloads: FreshFourRowPayloads, material: FreshAuthorityMaterial) {
        targetPayloads = payloads; publicDescriptor = material.initializationReply
        func digest(_ value:Data)->String { SHA256.hash(data:value).map{String(format:"%02x",$0)}.joined() }
        targetPayloadHashes = ["metadata":digest(payloads.metadata),"signing":digest(payloads.signing),"kem":digest(payloads.kem),"wrappedRoot":digest(payloads.wrappedRoot)]
        sameRootVerified = true; signingContinuityVerified = true
    }
}
enum AuxFreshFourRowPreparation {
    // Production-host wrapper supplies the actual capability policy; no CLI flags.
    // Invocation still requires independently enforced fresh admission/custody.
    static func prepareForCurrentHost(admission: CallerAssertedFreshAdmission) throws -> PreparedFreshAuxCohort {
        try admission.validate()
        let os26: Bool
        if #available(macOS 26.0, *) { os26 = true } else { os26 = false }
        let fresh = try AuxFreshInstallationFactory.prepare(admission:admission,secureEnclaveAvailable:SecureEnclave.isAvailable,macOS26Available:os26)
        return try prepareGeneratedMaterial(fresh)
    }
    // Trusted in-process fixture/integration seam. This is NOT an input parser.
    // Raw material possession does not prove new-scope absence or provenance.
    static func prepareGeneratedMaterial(_ fresh: FreshAuthorityMaterial) throws -> PreparedFreshAuxCohort {
        let rows = try verifiedRows(fresh)
        return .init(payloads:.init(metadata:rows.metadata,signing:fresh.signingPrivateRepresentation,kem:fresh.kemPrivateRepresentation,wrappedRoot:rows.wrappedRoot),material:fresh)
    }
    /** The metadata and wrapped-root rows for `fresh`, after the four rows import as the authority they name, open to its root
     * and sign what their public key verifies. A fresh home and a successor are written only past this. */
    static func verifiedRows(_ fresh: FreshAuthorityMaterial) throws -> (metadata: Data, wrappedRoot: Data, authority: AuxCapturedCommandAuthority) {
        guard fresh.root.count == 32 else { throw EnvelopePortError.rootMismatch }
        let metadataBytes = try JSONSerialization.data(withJSONObject:["scheme":"pq_v1","key_storage":fresh.keyStorage],options:[.sortedKeys])
        let metadata = try InstallationAuthorityMetadata(json:metadataBytes)
        let wrapped = try AuxSoftwarePqAuthority.wrap(root:fresh.root, kemPublicKey:fresh.kemPublicRepresentation).auxJson()
        let authority = try AuxCapturedCommandAuthority.imported(metadata:metadata,signingPrivate:fresh.signingPrivateRepresentation,signingPublic:fresh.signingPublicRepresentation,
            kemPrivate:fresh.kemPrivateRepresentation,kemPublic:fresh.kemPublicRepresentation,wrappedRoot:wrapped)
        guard try authority.root() == fresh.root else { throw EnvelopePortError.rootMismatch }
        let challenge = Data("aux.fresh.authority.continuity.v2".utf8)
        guard try authority.verifies(signature:authority.signature(for:challenge), message:challenge) else { throw EnvelopePortError.authorityMismatch }
        return (metadataBytes, wrapped, authority)
    }
}
