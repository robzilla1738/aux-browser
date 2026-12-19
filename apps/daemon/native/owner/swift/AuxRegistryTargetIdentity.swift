import Foundation

// A task in an isolated Space must retain that exact profile through registry writes.
func auxRegistryTargetChangesOwner(_ bytes:Data,_ owner:AuxMemoryAccountIdentity)->Bool {
    (try? AuxMemoryAccountIdentity.decode(bytes,account:owner.accountId,profile:owner.profileId)) != owner
}
