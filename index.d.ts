import { EventEmitter, EventMap } from 'bare-events'
import { Duplex } from 'bare-stream'

export type BluetoothState =
  | 'unknown'
  | 'resetting'
  | 'unsupported'
  | 'unauthorized'
  | 'poweredOff'
  | 'poweredOn'
  | 'turningOn'
  | 'turningOff'

export class BluetoothError extends Error {
  readonly name: 'BluetoothError'
  readonly code: string

  static NOT_POWERED_ON(state: BluetoothState): BluetoothError
  /** A GATT operation could not be sent. */
  static NOT_INITIATED(op: string): BluetoothError
  /** The platform has no such feature, such as L2CAP on Windows. */
  static UNSUPPORTED(feature: string): BluetoothError
}

export interface DiscoveredPeripheral {
  id: string
  name: string | null
  rssi: number | null
  serviceData: { [uuid: string]: Uint8Array } | null
  /** Canonical 128-bit lowercased UUIDs, empty when the peripheral advertised none. */
  serviceUUIDs: string[]
}

export interface ServiceOptions {
  primary?: boolean
}

export interface CharacteristicOptions {
  read?: boolean
  write?: boolean
  writeWithoutResponse?: boolean
  notify?: boolean
  indicate?: boolean
  permissions?: number
  value?: Uint8Array | null
}

export interface AdvertisingOptions {
  name?: string
  serviceUUIDs?: string[]
  serviceData?: { [uuid: string]: Uint8Array }
}

export interface ChannelOptions {
  encrypted?: boolean
}

export interface ReadRequest {
  characteristicUuid: string
  offset: number
}

export interface WriteRequest {
  characteristicUuid: string
  data: Uint8Array
  offset: number
  responseNeeded: boolean
}

/** Linux only. Nothing listening refuses the pairing. */
export interface PairRequest {
  deviceAddress: string
  name: string | null
  accept(): void
  reject(): void
}

export interface CentralEventMap extends EventMap {
  stateChange: [state: BluetoothState]
  discover: [peripheral: DiscoveredPeripheral]
  /** Linux only. The system dropped its record of the peripheral. */
  remove: [peripheral: { id: string }]
  connect: [peripheral: Peripheral]
  disconnect: [peripheral: Peripheral | null]
  pairRequest: [request: PairRequest]
  error: [error: Error]
}

export interface PeripheralEventMap extends EventMap {
  servicesDiscover: [services: Service[]]
  characteristicsDiscover: [service: Service | null, characteristics: Characteristic[]]
  read: [characteristic: Characteristic, data: Uint8Array]
  write: [characteristic: Characteristic]
  notify: [characteristic: Characteristic, data: Uint8Array]
  notifyState: [characteristic: Characteristic, isNotifying: boolean]
  disconnect: []
  channelOpen: [channel: L2CAPChannel]
  mtuChanged: [mtu: number]
  readyToSendWriteWithoutResponse: []
  error: [error: Error]
}

export interface ServerEventMap extends EventMap {
  stateChange: [state: BluetoothState]
  serviceAdd: [uuid: string]
  readRequest: [request: ReadRequest]
  writeRequest: [requests: WriteRequest[]]
  subscribe: [peer: unknown, characteristicUuid: string]
  unsubscribe: [peer: unknown, characteristicUuid: string]
  pairRequest: [request: PairRequest]
  error: [error: Error]
  channelPublish: [psm: number]
  channelOpen: [channel: L2CAPChannel]
  connecting: [deviceAddress: string]
  connected: [deviceAddress: string]
  disconnecting: [deviceAddress: string]
  disconnected: [deviceAddress: string]
  readyToUpdate: []
  notifySent: [deviceAddress: string, status: number]
}

export class Central extends EventEmitter<CentralEventMap> {
  constructor()

  readonly state: BluetoothState

  /** Throws `NOT_POWERED_ON` unless `state` is `'poweredOn'`. */
  startScan(
    serviceUUIDs?: string[],
    opts?: {
      allowDuplicates?: boolean
      scanMode?: number
      callbackType?: number
      transport?: 'auto' | 'le' | 'bredr'
    }
  ): void
  /** Does nothing unless `state` is `'poweredOn'`; the scan is already gone. */
  stopScan(): void
  connect(peripheral: DiscoveredPeripheral): void
  disconnect(peripheral: Peripheral): void
  /**
   * Linux only. Removes the system's record of the peripheral, cached
   * services and bonding included, and disconnects it if connected. It is
   * discovered again on its next advertisement.
   */
  removeDevice?(peripheral: DiscoveredPeripheral | Peripheral): void
  destroy(): void

  // Android only, undefined on other platforms
  static readonly SCAN_MODE_OPPORTUNISTIC: number | undefined
  static readonly SCAN_MODE_LOW_POWER: number | undefined
  static readonly SCAN_MODE_BALANCED: number | undefined
  static readonly SCAN_MODE_LOW_LATENCY: number | undefined

  static readonly CALLBACK_TYPE_ALL_MATCHES: number | undefined
  static readonly CALLBACK_TYPE_FIRST_MATCH: number | undefined
  static readonly CALLBACK_TYPE_MATCH_LOST: number | undefined
}

export class Peripheral extends EventEmitter<PeripheralEventMap> {
  readonly id: string
  readonly name: string | null
  readonly serviceData: { [uuid: string]: Uint8Array } | null
  /** Apple only. */
  readonly canSendWriteWithoutResponse?: boolean

  discoverServices(serviceUUIDs?: string[]): void
  discoverCharacteristics(service: Service, characteristicUUIDs?: string[]): void
  read(characteristic: Characteristic): void
  write(characteristic: Characteristic, data: Uint8Array, withResponse?: boolean): void
  subscribe(characteristic: Characteristic): void
  unsubscribe(characteristic: Characteristic): void
  openL2CAPChannel(psm: number): void
  requestMtu(mtu: number): void
  /** Apple only. */
  maximumWriteValueLength?(withResponse?: boolean): number
  destroy(): void

  static readonly PROPERTY_READ: number
  static readonly PROPERTY_WRITE_WITHOUT_RESPONSE: number
  static readonly PROPERTY_WRITE: number
  static readonly PROPERTY_NOTIFY: number
  static readonly PROPERTY_INDICATE: number
}

export class Server extends EventEmitter<ServerEventMap> {
  constructor()

  readonly state: BluetoothState

  addService(service: Service): void
  startAdvertising(opts?: AdvertisingOptions): void
  stopAdvertising(): void
  respondToRequest(
    request: ReadRequest | WriteRequest,
    result: number,
    data?: Uint8Array | null
  ): void
  /** `centrals` is Apple only: peers from the `'subscribe'` event; omit to notify every one. */
  updateValue(characteristic: Characteristic, data: Uint8Array, centrals?: unknown[]): boolean
  /** Apple only. `central` is a peer from the `'subscribe'` event. */
  maximumUpdateValueLength?(central: unknown): number
  /**
   * Android only. `deviceAddress` is a peer from the `'subscribe'` event; `confirm` sends an
   * indication instead of a notification.
   */
  notifyCharacteristicChanged?(
    deviceAddress: string,
    characteristic: Characteristic,
    confirm: boolean,
    data: Uint8Array
  ): boolean
  publishChannel(opts?: ChannelOptions): void
  unpublishChannel(psm: number): void
  removeAllServices?(): void
  destroy(): void

  static readonly STATE_UNKNOWN: number
  static readonly STATE_POWERED_ON: number
  static readonly STATE_POWERED_OFF: number
  static readonly STATE_RESETTING: number
  static readonly STATE_UNAUTHORIZED: number
  static readonly STATE_UNSUPPORTED: number

  static readonly PROPERTY_READ: number
  static readonly PROPERTY_WRITE_WITHOUT_RESPONSE: number
  static readonly PROPERTY_WRITE: number
  static readonly PROPERTY_NOTIFY: number
  static readonly PROPERTY_INDICATE: number

  static readonly PERMISSION_READABLE: number
  static readonly PERMISSION_WRITEABLE: number
  static readonly PERMISSION_READ_ENCRYPTED: number
  static readonly PERMISSION_WRITE_ENCRYPTED: number

  static readonly CONNECTION_STATE_DISCONNECTED: number
  static readonly CONNECTION_STATE_CONNECTING: number
  static readonly CONNECTION_STATE_CONNECTED: number
  static readonly CONNECTION_STATE_DISCONNECTING: number

  static readonly ATT_SUCCESS: number
  static readonly ATT_INVALID_HANDLE: number
  static readonly ATT_READ_NOT_PERMITTED: number
  static readonly ATT_WRITE_NOT_PERMITTED: number
  static readonly ATT_INSUFFICIENT_RESOURCES: number
  static readonly ATT_UNLIKELY_ERROR: number
}

export class L2CAPChannel extends Duplex {
  readonly psm: number
  readonly peer: string | null
}

export class Service {
  constructor(uuid: string, characteristics?: Characteristic[], opts?: ServiceOptions)

  readonly uuid: string
  readonly characteristics: Characteristic[]
  readonly primary: boolean
}

export class Characteristic {
  constructor(uuid: string, opts?: CharacteristicOptions)

  readonly uuid: string
  readonly properties: number
  readonly permissions: number | null
  value: Uint8Array | null

  static readonly PROPERTY_READ: number
  static readonly PROPERTY_WRITE_WITHOUT_RESPONSE: number
  static readonly PROPERTY_WRITE: number
  static readonly PROPERTY_NOTIFY: number
  static readonly PROPERTY_INDICATE: number
}
