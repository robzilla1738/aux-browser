import Foundation

@main
enum PdfPolicySizeTests {
    static func decode(_ hash:String,_ count:Int)throws->AuxFreshBootstrapPolicyContents {
        let object:[String:Any] = [
            "format":"aux.fresh.bootstrap.policy.v11", "role":"daemon",
            "accessGroup":AuxFreshBootstrapIdentity.team+".dev.aux.local",
            "authoritySelection":"aux.fresh.authority.host-availability.v1",
            "nativeHostLayout":"embedded-daemon", "taskLayout":"aux.native.task-control-split.v1",
            "storageLocation":["format":AuxNativeCurrentUserLocation.format], "policyGeneration":532,
            "pdfModule":["path":AuxFreshBootstrapPdfIdentity.relativePath,"identifier":AuxFreshBootstrapPdfIdentity.identifier,"sha256":hash,"bytes":count],
            "macOSUtilitiesModule":["path":AuxFreshBootstrapMacUtilitiesIdentity.relativePath,"identifier":AuxFreshBootstrapMacUtilitiesIdentity.identifier,"sha256":AuxFreshBootstrapMacUtilitiesIdentity.releaseSha256,"bytes":AuxFreshBootstrapMacUtilitiesIdentity.releaseBytes]
        ]
        return try AuxFreshBootstrapPolicyContents.decode(JSONSerialization.data(withJSONObject:object))
    }
    static func main()throws {
        let release=try decode(AuxFreshBootstrapPdfIdentity.releaseSha256,AuxFreshBootstrapPdfIdentity.releaseBytes)
        precondition(release.pdfBytes==AuxFreshBootstrapPdfIdentity.releaseBytes)
        let development=try decode(AuxFreshBootstrapPdfIdentity.sha256,AuxFreshBootstrapPdfIdentity.bytes)
        precondition(development.pdfBytes==AuxFreshBootstrapPdfIdentity.bytes)
        let rebuilt=try decode(AuxFreshBootstrapPdfIdentity.sharedEngineReleaseSha256,AuxFreshBootstrapPdfIdentity.sharedEngineReleaseBytes)
        precondition(rebuilt.pdfBytes==AuxFreshBootstrapPdfIdentity.sharedEngineReleaseBytes)
        let bounded=try decode(AuxFreshBootstrapPdfIdentity.boundedInputReleaseSha256,AuxFreshBootstrapPdfIdentity.boundedInputReleaseBytes)
        precondition(bounded.pdfBytes==AuxFreshBootstrapPdfIdentity.boundedInputReleaseBytes)
        do {
            _ = try decode(AuxFreshBootstrapPdfIdentity.boundedInputReleaseSha256,AuxFreshBootstrapPdfIdentity.sharedEngineReleaseBytes)
            fatalError("The bounded-input release hash with the previous release size must be refused")
        } catch {}
        precondition(AuxFreshBootstrapMacUtilitiesIdentity.accepts(AuxFreshBootstrapMacUtilitiesIdentity.atomicReleaseSha256,AuxFreshBootstrapMacUtilitiesIdentity.atomicReleaseBytes))
        precondition(!AuxFreshBootstrapMacUtilitiesIdentity.accepts(AuxFreshBootstrapMacUtilitiesIdentity.atomicReleaseSha256,AuxFreshBootstrapMacUtilitiesIdentity.releaseBytes))
        precondition(AuxFreshBootstrapMacUtilitiesIdentity.accepts(AuxFreshBootstrapMacUtilitiesIdentity.perfReleaseSha256,AuxFreshBootstrapMacUtilitiesIdentity.perfReleaseBytes))
        precondition(!AuxFreshBootstrapMacUtilitiesIdentity.accepts(AuxFreshBootstrapMacUtilitiesIdentity.perfReleaseSha256,AuxFreshBootstrapMacUtilitiesIdentity.atomicReleaseBytes))
        precondition(AuxFreshBootstrapMacUtilitiesIdentity.accepts(AuxFreshBootstrapMacUtilitiesIdentity.watchReleaseSha256,AuxFreshBootstrapMacUtilitiesIdentity.watchReleaseBytes))
        precondition(!AuxFreshBootstrapMacUtilitiesIdentity.accepts(AuxFreshBootstrapMacUtilitiesIdentity.watchReleaseSha256,AuxFreshBootstrapMacUtilitiesIdentity.perfReleaseBytes))
        do {
            _ = try decode(AuxFreshBootstrapPdfIdentity.sharedEngineReleaseSha256,AuxFreshBootstrapPdfIdentity.releaseBytes)
            fatalError("The rebuilt release hash with the previous release size must be refused")
        } catch {}
        do {
            _ = try decode(AuxFreshBootstrapPdfIdentity.releaseSha256,AuxFreshBootstrapPdfIdentity.bytes)
            fatalError("A release hash with the development size must be refused")
        } catch {}
        do {
            _ = try decode(AuxFreshBootstrapPdfIdentity.releaseSha256,AuxFreshBootstrapPdfIdentity.releaseBytes-1)
            fatalError("A release hash with a changed size must be refused")
        } catch {}
        print("PDF signed-policy size checks passed")
    }
}
