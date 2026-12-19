import CryptoKit
import Foundation

@testable import AuxRemote

extension RemoteControl {
  func installTestChannel(_ channel: RemoteSealedChannel, host: String) {
    rpcChannels[host] = channel
  }
}
struct Setup: Decodable {
  var host: String
  var relay: String
  var device: String
  var phoneKey: Data
  var publicKey: Data
  var port: UInt16
}

@main struct SealedReconnect {
  static func main() async throws {
    let setup = try JSONDecoder().decode(
      Setup.self, from: FileHandle.standardInput.readDataToEndOfFile())
    let client = RemoteControl(
      endpoints: .init(
        api: URL(string: "http://127.0.0.1:9")!, relay: URL(string: "http://127.0.0.1:9")!),
      store: MemoryRemoteCredentialStore(), pairStore: .init(service: "synthetic.\(UUID())"))
    let identity = (
      id: setup.device, key: try P256.KeyAgreement.PrivateKey(rawRepresentation: setup.phoneKey)
    )
    let custody = RemotePqPhoneCustody.memory()
    // Other local clients can touch the listener. Count only completed phone handshakes.
    var confirmedVersions: [Int] = []
    func connect(_ account: Int, _ host: String, expectedVersion: Int = 2) async throws
      -> RemoteSealedChannel
    {
      let wire = RemoteTCP(host: "127.0.0.1", port: setup.port)
      try await wire.start(timeout: 5)
      let mac = RemotePairedHost(
        hostID: setup.host, hostName: "Synthetic", relayHostID: setup.relay, accountID: account,
        publicKey: setup.publicKey, addresses: ["127.0.0.1"], port: setup.port)
      let connection = try await RemoteSealedConnection.resume(
        wire: wire, host: mac, identity: identity, custody: custody, timeout: 10)
      precondition(
        connection.hybrid && connection.path == .lan && connection.version == expectedVersion)
      confirmedVersions.append(connection.version)
      print("Sealed direct v" + String(connection.version) + " confirmed")
      let channel = RemoteSealedChannel(connection: connection, route: .privateNetwork)
      await channel.start()
      await client.installTestChannel(channel, host: host)
      return channel
    }
    let old = try await connect(2, "old")
    let legacy = try await client.updatesStatus(host: "old")
    precondition(legacy.jobs == nil)
    let oldResult = try await client.updateAllClis(host: "old")
    precondition(oldResult.ok && oldResult.updated == 1)
    await old.close()
    print("Synthetic hybrid v2 sealed direct session: legacy update negotiation passed")
    let start = try await connect(1, "mac")
    let first = try await client.updatesStatus(host: "mac")
    precondition(first.jobs == [])
    let jobID = UUID()
    let payload: JSONValue = [
      "jobId": .string(jobID.uuidString.lowercased()), "async": true, "onlyOutdated": false,
    ]
    do {
      _ = try await start.call("updates.updateAllClis", input: payload, deadline: .seconds(5))
      throw URLError(.badServerResponse)
    } catch let error as RemoteError {
      precondition(error.mayHaveRun || error.code == "NETWORK")
    }
    let resumed = try await connect(1, "mac", expectedVersion: 3)
    let job = try await client.startUpdate(.allClis(onlyOutdated: false), host: "mac", jobID: jobID)
    precondition(
      job.active && job.id == jobID.uuidString.lowercased()
        && job.message(for: "codex", waitingForReconnect: true) == "Updated to 2")
    let pending = try await client.updatesStatus(host: "mac", refresh: true)
    precondition(pending.jobs?.first?.message(for: "claude") == "1 of 2 finished")
    let completed = try await client.updatesStatus(host: "mac")
    precondition(
      completed.jobs?.first?.status == .failed
        && completed.jobs?.first?.message(for: "claude") == "Install failed")
    print(
      "Lost encrypted start reply, new TCP connection and hybrid handshake, seven MiB segmented status, mixed result passed"
    )
    let writer = UUID().uuidString.lowercased()
    let token = (Int(1) << 47) - 3
    let open = try await client.terminalRead(
      "term", since: 0, terminal: nil, wait: nil, writerID: writer, host: "mac")
    precondition(open.terminal == token && open.ackSeq == 0)
    let input: JSONValue = [
      "sessionId": "term", "writerId": .string(writer), "seq": 1,
      "terminal": .number(Double(token)), "data": "first",
    ]
    do {
      _ = try await resumed.call("code.terminalWrite", input: input, deadline: .seconds(5))
      throw URLError(.badServerResponse)
    } catch let error as RemoteError {
      precondition(error.mayHaveRun || error.code == "NETWORK")
    }
    let again = try await connect(1, "mac", expectedVersion: 3)
    let read = try await client.terminalRead(
      "term", since: 0, terminal: token, wait: nil, writerID: writer, host: "mac")
    precondition(read.ackSeq == 1)
    let duplicate = try await client.terminalWrite(
      "term", data: "first", writerID: writer, seq: 1, terminal: token, host: "mac")
    precondition(duplicate.duplicate && duplicate.ackSeq == 1)
    let next = try await client.terminalWrite(
      "term", data: "second", writerID: writer, seq: 2, terminal: token, host: "mac")
    precondition(next.ackSeq == 2)
    print(
      "Sealed PTY writes: lost acknowledgement, reconciled cursor, duplicate suppression, next write passed"
    )
    await again.close()
    precondition(confirmedVersions == [2, 2, 3, 3])
  }
}
