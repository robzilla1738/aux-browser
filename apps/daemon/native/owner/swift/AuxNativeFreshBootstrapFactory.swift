// Source-faithful generation behind the actual sealed native fresh capture.
import Foundation

enum AuxNativeFreshBootstrapFactory {
    // Actual sealed probe consumes the retained home's one initial attempt before
    // reauthentication/real five-row probes. No caller review/availability flags.
    static func prepare(capture:AuxFreshNativeSecureCapture,coldGuard:AuxFreshColdInstallerGuard)throws->PreparedFreshAuxCohort {
        try capture.takeAbsentForGeneration()
        try coldGuard.revalidate()
        let material=try AuxFreshInstallationFactory.generate(kind:AuxFreshInstallationFactory.currentHost,root:AuxFreshInstallationFactory.newRoot(),
            checkpoint:{try coldGuard.revalidate()})
        let cohort=try AuxFreshFourRowPreparation.prepareGeneratedMaterial(material)
        try coldGuard.revalidate();return cohort
    }
}
