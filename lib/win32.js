const bluetooth = require('bare-bluetooth-win32')
const EventEmitter = require('bare-events')
const errors = require('./errors')
const {
  assertPoweredOn,
  toUUID,
  DiscoveredPeripheral,
  ReadRequest,
  WriteRequest
} = require('./common')

const { constants } = bluetooth

const SUCCESS = constants.gattCommunicationStatus.SUCCESS
const PROTOCOL_ERROR = constants.gattCommunicationStatus.PROTOCOL_ERROR
const UNCACHED = constants.cacheMode.UNCACHED
const CCCD = constants.clientCharacteristicConfigurationDescriptorValue
const WRITE_WITH_RESPONSE = constants.writeOption.WRITE_WITH_RESPONSE
const WRITE_WITHOUT_RESPONSE = constants.writeOption.WRITE_WITHOUT_RESPONSE

const EMPTY = new Uint8Array(0)

// Android's values, so a bitmask built against Server.PERMISSION_* on one
// platform reads the same here.
const PERMISSION_READABLE = 0x01
const PERMISSION_READ_ENCRYPTED = 0x02
const PERMISSION_WRITEABLE = 0x10
const PERMISSION_WRITE_ENCRYPTED = 0x20

// A radio the firmware or a hardware switch disabled is off to the caller.
const STATES = new Map([
  [constants.radioState.UNKNOWN, 'unknown'],
  [constants.radioState.ON, 'poweredOn'],
  [constants.radioState.OFF, 'poweredOff'],
  [constants.radioState.DISABLED, 'poweredOff']
])

// The size of the UUID that leads each kind of service data section.
const SERVICE_DATA = new Map([
  [constants.advertisementDataType.SERVICE_DATA_16BIT_UUIDS, 2],
  [constants.advertisementDataType.SERVICE_DATA_32BIT_UUIDS, 4],
  [constants.advertisementDataType.SERVICE_DATA_128BIT_UUIDS, 16]
])

function toFilter(uuids) {
  if (!uuids || uuids.length === 0) return null
  return new Set(uuids.map(toUUID))
}

function nameOf(table, value) {
  for (const [name, entry] of Object.entries(table)) {
    if (entry === value) return name
  }
  return '0x' + Number(value).toString(16).padStart(2, '0')
}

function failed(op, code) {
  const err = new Error(`${op} failed: ${code}`)
  err.code = code
  return err
}

// WinRT resolves a refused GATT call with a status rather than rejecting.
function gattError(op, result) {
  return failed(
    op,
    result.status === PROTOCOL_ERROR
      ? nameOf(constants.gattProtocolError, result.protocolError)
      : nameOf(constants.gattCommunicationStatus, result.status)
  )
}

function bluetoothError(op, error) {
  return failed(op, nameOf(constants.bluetoothError, error))
}

function toAddress(address) {
  return address.toString(16).padStart(12, '0').match(/../g).join(':')
}

// UUIDs travel little-endian in advertising data.
function toSectionUUID(bytes) {
  let hex = ''
  for (let i = bytes.byteLength - 1; i >= 0; i--) hex += bytes[i].toString(16).padStart(2, '0')
  if (hex.length < 32) return toUUID(hex)

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join('-')
}

// Resolves the radio of the default adapter, or null when the machine has no
// adapter or the adapter cannot play the role.
async function radioFor(role) {
  const adapter = await bluetooth.BluetoothAdapter.getDefaultAsync()
  if (adapter === null || !adapter[role]) return null

  return adapter.getRadioAsync()
}

function power(emitter, role) {
  radioFor(role).then(
    (radio) => {
      if (emitter._destroyed) {
        if (radio !== null) radio.destroy()
        return
      }

      emitter._radio = radio

      if (radio === null) return emitter._onstate('unsupported')

      radio.on('stateChanged', () => emitter._onstate(STATES.get(radio.state) || 'unknown'))
      emitter._onstate(STATES.get(radio.state) || 'unknown')
    },
    (err) => emitter.emit('error', err)
  )
}

class Characteristic {
  constructor(uuid, opts = {}, handle = null) {
    // A discovered characteristic is owned by Windows and read-only to us; one
    // we build is a local description of a service we are about to publish.
    this._discovered = handle !== null
    this._native = handle
    this._onvalue = null

    if (handle) {
      this._uuid = handle.uuid
      this._properties = handle.characteristicProperties & 0xff
      this._permissions = null
      this._value = null
      return
    }

    this._uuid = toUUID(uuid)
    this._properties =
      (opts.read ? 0x02 : 0) |
      (opts.writeWithoutResponse ? 0x04 : 0) |
      (opts.write ? 0x08 : 0) |
      (opts.notify ? 0x10 : 0) |
      (opts.indicate ? 0x20 : 0)
    this._permissions = opts.permissions ?? null
    this._value = opts.value || null
  }

  get uuid() {
    return this._uuid
  }

  get properties() {
    return this._properties
  }

  get permissions() {
    return this._permissions
  }

  get value() {
    return this._value
  }

  set value(v) {
    if (this._discovered) {
      throw new Error('Cannot set the value of a discovered characteristic')
    }
    this._value = v
  }

  static _from(handle) {
    return new Characteristic(null, null, handle)
  }

  [Symbol.for('bare.inspect')]() {
    return { __proto__: { constructor: Characteristic }, uuid: this.uuid }
  }
}

Characteristic.PROPERTY_READ = 0x02
Characteristic.PROPERTY_WRITE_WITHOUT_RESPONSE = 0x04
Characteristic.PROPERTY_WRITE = 0x08
Characteristic.PROPERTY_NOTIFY = 0x10
Characteristic.PROPERTY_INDICATE = 0x20

class Service {
  constructor(uuid, characteristics, opts, handle = null) {
    this._native = handle
    this._provider = null
    this._discovery = null
    this._uuid = handle ? handle.uuid : toUUID(uuid)
    this._characteristics = handle ? [] : characteristics || []
    this._primary = handle ? true : !opts || opts.primary !== false
  }

  get uuid() {
    return this._uuid
  }

  get characteristics() {
    return this._characteristics
  }

  get primary() {
    return this._primary
  }

  static _from(handle) {
    return new Service(null, null, null, handle)
  }

  [Symbol.for('bare.inspect')]() {
    return { __proto__: { constructor: Service }, uuid: this.uuid }
  }
}

// WinRT has no L2CAP channel API.
class L2CAPChannel {
  constructor() {
    throw errors.UNSUPPORTED('L2CAP')
  }
}

// Windows hands over one packet at a time, and a device spreads its name, its
// service UUIDs and its service data over an advertisement and a scan
// response. What was heard from one address is kept together here.
class Advertiser {
  constructor(address) {
    this.address = address
    this.addressType = constants.addressType.UNSPECIFIED
    this.id = toAddress(address)
    this.name = null
    this.rssi = null
    this.serviceUUIDs = []
    this._serviceData = {}
  }

  get serviceData() {
    return Object.keys(this._serviceData).length > 0 ? this._serviceData : null
  }

  update(received) {
    const { localName, serviceUuids, dataSections } = received.advertisement

    this.addressType = received.bluetoothAddressType
    this.rssi = received.rawSignalStrengthInDBm

    if (localName !== '') this.name = localName

    for (const uuid of serviceUuids) {
      if (!this.serviceUUIDs.includes(uuid)) this.serviceUUIDs.push(uuid)
    }

    for (const { dataType, data } of dataSections) {
      const size = SERVICE_DATA.get(dataType)
      if (size === undefined || data.byteLength < size) continue

      this._serviceData[toSectionUUID(data.subarray(0, size))] = data.subarray(size)
    }
  }

  matches(filter) {
    return filter === null || this.serviceUUIDs.some((uuid) => filter.has(uuid))
  }
}

class Peripheral extends EventEmitter {
  constructor(advertiser, device, session, services) {
    super()
    this._advertiser = advertiser
    this._device = device
    this._session = session
    this._services = services.map(Service._from)
    this._closed = false
    this._onclose = null

    device.on('connectionStatusChanged', this._onstatus.bind(this))
    if (session !== null) session.on('maxPduSizeChanged', this._onmtu.bind(this))
  }

  get id() {
    return this._advertiser.id
  }

  get name() {
    return this._advertiser.name
  }

  get serviceData() {
    return this._advertiser.serviceData
  }

  // Connecting already ran the one discovery that brought the link up, and a
  // second one would hand out wrappers that close each other's services.
  discoverServices(serviceUUIDs) {
    const filter = toFilter(serviceUUIDs)

    queueMicrotask(() => {
      if (this._closed) return

      this.emit(
        'servicesDiscover',
        this._services.filter((service) => !filter || filter.has(service.uuid))
      )
    })
  }

  // One discovery per service, so a characteristic keeps the object its
  // subscription listens on.
  discoverCharacteristics(service, characteristicUUIDs) {
    const filter = toFilter(characteristicUUIDs)

    if (service._discovery === null) {
      service._discovery = service._native.getCharacteristicsAsync(UNCACHED).then((result) => {
        if (result.status !== SUCCESS) throw gattError('discoverCharacteristics', result)

        service._characteristics = result.characteristics.map(Characteristic._from)
      })

      service._discovery.catch(() => {
        service._discovery = null
      })
    }

    service._discovery.then(
      () => {
        if (this._closed) return

        this.emit(
          'characteristicsDiscover',
          service,
          service._characteristics.filter((c) => !filter || filter.has(c.uuid))
        )
      },
      (err) => this._onerror(err)
    )
  }

  read(characteristic) {
    this._run('read', characteristic._native.readValueAsync(UNCACHED), (result) =>
      this.emit('read', characteristic, result.value)
    )
  }

  write(characteristic, data, withResponse = true) {
    const option = withResponse ? WRITE_WITH_RESPONSE : WRITE_WITHOUT_RESPONSE

    this._run('write', characteristic._native.writeValueWithResultAsync(data, option), () =>
      this.emit('write', characteristic)
    )
  }

  subscribe(characteristic) {
    const native = characteristic._native

    if (characteristic._onvalue === null) {
      characteristic._onvalue = (changed) =>
        this.emit('notify', characteristic, changed.characteristicValue)
      native.on('valueChanged', characteristic._onvalue)
    }

    const value =
      characteristic.properties & Characteristic.PROPERTY_NOTIFY ? CCCD.NOTIFY : CCCD.INDICATE

    this._run(
      'subscribe',
      native.writeClientCharacteristicConfigurationDescriptorWithResultAsync(value),
      () => this.emit('notifyState', characteristic, true)
    )
  }

  unsubscribe(characteristic) {
    const native = characteristic._native

    this._run(
      'unsubscribe',
      native.writeClientCharacteristicConfigurationDescriptorWithResultAsync(CCCD.NONE),
      () => {
        if (characteristic._onvalue !== null) native.off('valueChanged', characteristic._onvalue)
        characteristic._onvalue = null
        this.emit('notifyState', characteristic, false)
      }
    )
  }

  openL2CAPChannel() {
    queueMicrotask(() => this._onerror(errors.UNSUPPORTED('L2CAP')))
  }

  // Windows negotiates the ATT MTU itself and offers no way to ask for one.
  requestMtu() {}

  destroy() {
    this._close()
  }

  [Symbol.for('bare.inspect')]() {
    return {
      __proto__: { constructor: Peripheral },
      id: this.id,
      name: this.name,
      serviceData: this.serviceData
    }
  }

  _run(op, promise, done) {
    promise.then(
      (result) => {
        if (this._closed) return
        if (result.status !== SUCCESS) return this.emit('error', gattError(op, result))

        done(result)
      },
      (err) => this._onerror(err)
    )
  }

  // Closing the device is the only way to drop the link, and a closed device
  // reports nothing, so the disconnect is announced here.
  _close() {
    if (this._closed) return
    this._closed = true

    if (this._session !== null) {
      this._session.maintainConnection = false
      this._session.destroy()
    }

    for (const service of this._services) {
      for (const characteristic of service._characteristics) characteristic._native.destroy()
      service._native.destroy()
    }

    this._device.destroy()

    this.emit('disconnect')
    if (this._onclose !== null) this._onclose()
  }

  _onstatus() {
    if (this._closed) return
    if (this._device.connectionStatus === constants.connectionStatus.DISCONNECTED) this._close()
  }

  _onmtu() {
    if (!this._closed) this.emit('mtuChanged', this._session.maxPduSize)
  }

  // A call still in flight when the link closes fails for that reason alone.
  _onerror(error) {
    if (!this._closed) this.emit('error', error)
  }
}

Peripheral.PROPERTY_READ = Characteristic.PROPERTY_READ
Peripheral.PROPERTY_WRITE_WITHOUT_RESPONSE = Characteristic.PROPERTY_WRITE_WITHOUT_RESPONSE
Peripheral.PROPERTY_WRITE = Characteristic.PROPERTY_WRITE
Peripheral.PROPERTY_NOTIFY = Characteristic.PROPERTY_NOTIFY
Peripheral.PROPERTY_INDICATE = Characteristic.PROPERTY_INDICATE

class Central extends EventEmitter {
  constructor() {
    super()
    this._state = 'unknown'
    this._radio = null
    this._destroyed = false
    this._watcher = null
    this._filter = null
    this._advertisers = new Map()
    this._peripherals = new Set()

    power(this, 'isCentralRoleSupported')
  }

  get state() {
    return this._state
  }

  // Windows filters packet by packet and wants every UUID at once, which drops
  // the scan response carrying the name. Filtering what was heard from an
  // address keeps the name and matches any of the UUIDs, as elsewhere.
  startScan(serviceUUIDs) {
    assertPoweredOn(this._state)

    this.stopScan()

    this._filter = toFilter(serviceUUIDs)
    this._advertisers.clear()

    const watcher = new bluetooth.BluetoothLEAdvertisementWatcher()

    // A passive scan never asks for the scan response.
    watcher.scanningMode = constants.scanningMode.ACTIVE
    watcher.on('received', this._onreceived.bind(this))
    watcher.start()

    this._watcher = watcher
  }

  // A watcher cannot start again until Windows reports it stopped, so each
  // scan gets its own.
  stopScan() {
    if (this._watcher === null) return

    this._watcher.destroy()
    this._watcher = null
  }

  connect(discovered) {
    const advertiser = this._advertisers.get(discovered.id)
    if (!advertiser) {
      this.emit('error', new Error(`Unknown peripheral: ${discovered.id}`))
      return
    }

    this._open(advertiser).then(
      (peripheral) => {
        if (this._destroyed) return peripheral.destroy()

        this._peripherals.add(peripheral)
        peripheral._onclose = () => {
          this._peripherals.delete(peripheral)
          this.emit('disconnect', peripheral)
        }

        this.emit('connect', peripheral)
      },
      (err) => this._onerror(err)
    )
  }

  disconnect(peripheral) {
    peripheral.destroy()
  }

  destroy() {
    if (this._destroyed) return
    this._destroyed = true

    this.stopScan()
    this._advertisers.clear()

    for (const peripheral of this._peripherals) {
      peripheral._onclose = null
      peripheral.destroy()
    }
    this._peripherals.clear()

    if (this._radio !== null) this._radio.destroy()
    this._radio = null
  }

  [Symbol.dispose]() {
    this.destroy()
  }

  [Symbol.for('bare.inspect')]() {
    return { __proto__: { constructor: Central }, state: this._state }
  }

  // Creating a device does not connect to it: the first GATT operation brings
  // the link up, so the peripheral only exists once a discovery succeeded.
  async _open(advertiser) {
    const device = await bluetooth.BluetoothLEDevice.fromBluetoothAddressAsync(
      advertiser.address,
      advertiser.addressType
    )
    if (device === null) throw new Error(`Unknown peripheral: ${advertiser.id}`)

    let session = null

    try {
      session = await bluetooth.GattSession.fromDeviceIdAsync(device.bluetoothDeviceId)
      if (session !== null && session.canMaintainConnection) session.maintainConnection = true

      const result = await device.getGattServicesAsync(UNCACHED)
      if (result.status !== SUCCESS) throw gattError('connect', result)

      return new Peripheral(advertiser, device, session, result.services)
    } catch (err) {
      if (session !== null) session.destroy()
      device.destroy()
      throw err
    }
  }

  _onstate(state) {
    if (state === this._state) return

    this._state = state
    if (state !== 'poweredOn') this.stopScan()
    this.emit('stateChange', state)
  }

  _onreceived(received) {
    const id = toAddress(received.bluetoothAddress)

    let advertiser = this._advertisers.get(id)
    if (advertiser === undefined) {
      advertiser = new Advertiser(received.bluetoothAddress)
      this._advertisers.set(id, advertiser)
    }

    advertiser.update(received)

    if (advertiser.matches(this._filter)) {
      this.emit('discover', new DiscoveredPeripheral(advertiser))
    }
  }

  _onerror(error) {
    if (!this._destroyed) this.emit('error', error)
  }
}

// Android knobs, declared for a uniform API but ignored by startScan here.
Central.SCAN_MODE_OPPORTUNISTIC = undefined
Central.SCAN_MODE_LOW_POWER = undefined
Central.SCAN_MODE_BALANCED = undefined
Central.SCAN_MODE_LOW_LATENCY = undefined

Central.CALLBACK_TYPE_ALL_MATCHES = undefined
Central.CALLBACK_TYPE_FIRST_MATCH = undefined
Central.CALLBACK_TYPE_MATCH_LOST = undefined

// A read is answered by the app through server.respondToRequest().
class PendingRead {
  constructor(characteristicUuid, request) {
    this.characteristicUuid = characteristicUuid
    this.offset = request.offset
    this._request = request
  }

  _respond(result, data) {
    if (result === 0) this._request.respondWithValue(data || EMPTY)
    else this._request.respondWithProtocolError(result)
  }
}

// A write with response waits for server.respondToRequest() like a read; a
// write without response has nothing to send back.
class PendingWrite {
  constructor(characteristicUuid, request) {
    this.characteristicUuid = characteristicUuid
    this.offset = request.offset
    this.data = request.value
    this.responseNeeded = request.option === WRITE_WITH_RESPONSE
    this._request = request
  }

  _respond(result) {
    if (!this.responseNeeded) return
    if (result === 0) this._request.respond()
    else this._request.respondWithProtocolError(result)
  }
}

class Server extends EventEmitter {
  constructor() {
    super()
    this._state = 'unknown'
    this._radio = null
    this._destroyed = false
    this._services = []
    this._advertising = new Set()
    this._pending = Promise.resolve()

    power(this, 'isPeripheralRoleSupported')
  }

  get state() {
    return this._state
  }

  addService(service) {
    if (this._services.some((s) => s.uuid === service.uuid)) {
      this._queue(() => this.emit('serviceAdd', service.uuid))
      return
    }

    this._services.push(service)

    this._queue(async () => {
      try {
        await this._publish(service)
      } catch (err) {
        this._unpublish(service)
        this._services = this._services.filter((s) => s !== service)
        throw err
      }

      // Removed while it was being published.
      if (!this._services.includes(service)) return this._unpublish(service)

      this.emit('serviceAdd', service.uuid)
    })
  }

  respondToRequest(request, result, data) {
    request._native._respond(result, data)
  }

  updateValue(characteristic, data) {
    characteristic._value = data

    const native = characteristic._native
    if (native === null) return false

    native.notifyValueAsync(data).catch((err) => this._onerror(err))
    return true
  }

  // Windows advertises a GATT service provider and nothing else: there is no
  // local name, and the service data is that of the provider's own service.
  startAdvertising(opts = {}) {
    const filter = toFilter(opts.serviceUUIDs)

    const serviceData = new Map()
    for (const [uuid, data] of Object.entries(opts.serviceData || {})) {
      serviceData.set(toUUID(uuid), data)
    }

    this._queue(() => {
      const services = this._services.filter(
        (service) => service._provider !== null && (!filter || filter.has(service.uuid))
      )
      if (services.length === 0) throw new Error('No service to advertise')

      for (const service of services) {
        if (this._advertising.has(service)) continue

        const parameters = new bluetooth.GattServiceProviderAdvertisingParameters()
        parameters.isConnectable = true
        parameters.isDiscoverable = true
        if (serviceData.has(service.uuid)) parameters.serviceData = serviceData.get(service.uuid)

        service._provider.startAdvertising(parameters)
        this._advertising.add(service)
      }
    })
  }

  stopAdvertising() {
    this._queue(() => {
      for (const service of this._advertising) {
        this._advertising.delete(service)
        service._provider.stopAdvertising()
      }
    })
  }

  publishChannel() {
    queueMicrotask(() => this._onerror(errors.UNSUPPORTED('L2CAP')))
  }

  unpublishChannel() {}

  removeAllServices() {
    const services = this._services
    this._services = []

    this._queue(() => {
      for (const service of services) this._unpublish(service)
    })
  }

  destroy() {
    if (this._destroyed) return

    this.removeAllServices()
    this._destroyed = true

    this._queue(() => {
      if (this._radio !== null) this._radio.destroy()
      this._radio = null
    })
  }

  [Symbol.dispose]() {
    this.destroy()
  }

  [Symbol.for('bare.inspect')]() {
    return { __proto__: { constructor: Server }, state: this._state }
  }

  // One step at a time: a service must exist before it is advertised.
  _queue(step) {
    this._pending = this._pending.then(step).catch((err) => this._onerror(err))
  }

  async _publish(service) {
    const created = await bluetooth.GattServiceProvider.createAsync(service.uuid)
    if (created.error !== constants.bluetoothError.SUCCESS) {
      throw bluetoothError('addService', created.error)
    }

    service._provider = created.serviceProvider

    for (const characteristic of service.characteristics) {
      const parameters = new bluetooth.GattLocalCharacteristicParameters()
      parameters.characteristicProperties = characteristic.properties

      if (characteristic.permissions & PERMISSION_READ_ENCRYPTED) {
        parameters.readProtectionLevel = constants.protectionLevel.ENCRYPTION_REQUIRED
      }
      if (characteristic.permissions & PERMISSION_WRITE_ENCRYPTED) {
        parameters.writeProtectionLevel = constants.protectionLevel.ENCRYPTION_REQUIRED
      }

      const result = await service._provider.service.createCharacteristicAsync(
        characteristic.uuid,
        parameters
      )
      if (result.error !== constants.bluetoothError.SUCCESS) {
        throw bluetoothError('addService', result.error)
      }

      characteristic._native = result.characteristic
      this._attach(characteristic)
    }
  }

  _unpublish(service) {
    this._advertising.delete(service)

    for (const characteristic of service.characteristics) {
      if (characteristic._native !== null) characteristic._native.destroy()
      characteristic._native = null
    }

    if (service._provider !== null) service._provider.destroy()
    service._provider = null
  }

  // Windows answers a characteristic that has a static value by itself and
  // drops its write property, so every request is answered from here instead.
  _attach(characteristic) {
    const native = characteristic._native
    const uuid = characteristic.uuid
    const properties = characteristic.properties

    if (properties & Characteristic.PROPERTY_READ) {
      native.on('readRequested', (args) => {
        args
          .getRequestAsync()
          .then((request) => {
            if (request === null) return

            // Nobody to ask means the value is the answer, as a central would
            // expect from a characteristic that was given one.
            if (this.listenerCount('readRequest') === 0) {
              return request.respondWithValue(
                (characteristic.value || EMPTY).subarray(request.offset)
              )
            }

            this.emit('readRequest', new ReadRequest(new PendingRead(uuid, request)))
          })
          .catch((err) => this._onerror(err))
      })
    }

    if (
      properties &
      (Characteristic.PROPERTY_WRITE | Characteristic.PROPERTY_WRITE_WITHOUT_RESPONSE)
    ) {
      native.on('writeRequested', (args) => {
        args
          .getRequestAsync()
          .then((request) => {
            if (request === null) return

            if (this.listenerCount('writeRequest') === 0) return request.respond()

            const write = new PendingWrite(uuid, request)

            this.emit('writeRequest', [new WriteRequest(write)])
            if (!write.responseNeeded) request.respond()
          })
          .catch((err) => this._onerror(err))
      })
    }

    if (properties & (Characteristic.PROPERTY_NOTIFY | Characteristic.PROPERTY_INDICATE)) {
      let subscribed = 0

      // Windows hands out new client objects on every read, so a peer has no
      // identity to report: only the count says who came and went.
      native.on('subscribedClientsChanged', () => {
        const count = native.subscribedClients.length

        for (; subscribed < count; subscribed++) this.emit('subscribe', null, uuid)
        for (; subscribed > count; subscribed--) this.emit('unsubscribe', null, uuid)
      })
    }
  }

  _onstate(state) {
    if (state === this._state) return

    this._state = state
    this.emit('stateChange', state)
  }

  _onerror(error) {
    if (!this._destroyed) this.emit('error', error)
  }
}

Server.STATE_UNKNOWN = 0
Server.STATE_RESETTING = 1
Server.STATE_UNSUPPORTED = 2
Server.STATE_UNAUTHORIZED = 3
Server.STATE_POWERED_OFF = 4
Server.STATE_POWERED_ON = 5

Server.PROPERTY_READ = Characteristic.PROPERTY_READ
Server.PROPERTY_WRITE_WITHOUT_RESPONSE = Characteristic.PROPERTY_WRITE_WITHOUT_RESPONSE
Server.PROPERTY_WRITE = Characteristic.PROPERTY_WRITE
Server.PROPERTY_NOTIFY = Characteristic.PROPERTY_NOTIFY
Server.PROPERTY_INDICATE = Characteristic.PROPERTY_INDICATE

Server.PERMISSION_READABLE = PERMISSION_READABLE
Server.PERMISSION_READ_ENCRYPTED = PERMISSION_READ_ENCRYPTED
Server.PERMISSION_WRITEABLE = PERMISSION_WRITEABLE
Server.PERMISSION_WRITE_ENCRYPTED = PERMISSION_WRITE_ENCRYPTED

Server.CONNECTION_STATE_DISCONNECTED = 0
Server.CONNECTION_STATE_CONNECTING = 1
Server.CONNECTION_STATE_CONNECTED = 2
Server.CONNECTION_STATE_DISCONNECTING = 3

Server.ATT_SUCCESS = 0x00
Server.ATT_INVALID_HANDLE = 0x01
Server.ATT_READ_NOT_PERMITTED = 0x02
Server.ATT_WRITE_NOT_PERMITTED = 0x03
Server.ATT_INSUFFICIENT_RESOURCES = 0x11
Server.ATT_UNLIKELY_ERROR = 0x0e

exports.Central = Central
exports.Server = Server
exports.Peripheral = Peripheral
exports.L2CAPChannel = L2CAPChannel
exports.Service = Service
exports.Characteristic = Characteristic
