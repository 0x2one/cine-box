import { describe, expect, it } from 'vitest'
import { isValidLanHost, isValidLanPort, sortLanAddresses, urlsFor } from '../lan/lan-config'
import { LAN_ALL_INTERFACES, type LanAddress } from '../lan/lan-types'

const loopback: LanAddress = { name: '本机', address: '127.0.0.1', loopback: true }

describe('isValidLanHost', (): void => {
  it('只接受 0.0.0.0 与合法 IPv4', (): void => {
    expect(isValidLanHost(LAN_ALL_INTERFACES)).toBe(true)
    expect(isValidLanHost('192.168.1.5')).toBe(true)
    expect(isValidLanHost('::1')).toBe(false)
    expect(isValidLanHost('example.com')).toBe(false)
    expect(isValidLanHost('')).toBe(false)
  })
})

describe('isValidLanPort', (): void => {
  it('必须是 1024-65535 之间的整数', (): void => {
    expect(isValidLanPort(1024)).toBe(true)
    expect(isValidLanPort(8090)).toBe(true)
    expect(isValidLanPort(65535)).toBe(true)
    expect(isValidLanPort(1023)).toBe(false)
    expect(isValidLanPort(65536)).toBe(false)
    expect(isValidLanPort(80.5)).toBe(false)
    expect(isValidLanPort(Number.NaN)).toBe(false)
  })
})

describe('urlsFor', (): void => {
  it('绑定了具体地址时只返回那一个', (): void => {
    expect(urlsFor('192.168.1.9', 9000, [loopback])).toEqual(['http://192.168.1.9:9000/'])
  })

  it('绑定全部网卡时优先列局域网地址', (): void => {
    const addresses: LanAddress[] = [
      { name: 'WLAN', address: '192.168.1.5', loopback: false },
      { name: '以太网', address: '10.0.0.8', loopback: false },
      loopback
    ]
    expect(urlsFor(LAN_ALL_INTERFACES, 8090, addresses)).toEqual([
      'http://192.168.1.5:8090/',
      'http://10.0.0.8:8090/'
    ])
  })

  it('只有回环地址时退回本机地址，没有地址时为空列表', (): void => {
    expect(urlsFor(LAN_ALL_INTERFACES, 8090, [loopback])).toEqual(['http://127.0.0.1:8090/'])
    expect(urlsFor(LAN_ALL_INTERFACES, 8090, [])).toEqual([])
  })
})

describe('sortLanAddresses', (): void => {
  it('真实网卡在前，回环与虚拟网卡靠后', (): void => {
    const addresses: LanAddress[] = [
      { name: 'vEthernet (WSL)', address: '172.20.0.1', loopback: false },
      { name: 'WLAN', address: '192.168.1.20', loopback: false },
      { name: '以太网', address: '10.0.0.5', loopback: false },
      loopback,
      { name: 'WLAN', address: '192.168.1.3', loopback: false }
    ]
    const sorted = sortLanAddresses(addresses)
    expect(sorted.map((item) => `${item.name} ${item.address}`)).toEqual([
      'WLAN 192.168.1.3',
      'WLAN 192.168.1.20',
      '以太网 10.0.0.5',
      '本机 127.0.0.1',
      'vEthernet (WSL) 172.20.0.1'
    ])
    // 纯函数：不改调用方的数组
    expect(addresses[0].name).toBe('vEthernet (WSL)')
  })

  it('同一块网卡里家用网段排在内网 / 链路地址前', (): void => {
    const sorted = sortLanAddresses([
      { name: 'WLAN', address: '172.16.0.9', loopback: false },
      { name: 'WLAN', address: '169.254.1.2', loopback: false },
      { name: 'WLAN', address: '192.168.0.9', loopback: false },
      { name: 'WLAN', address: '10.1.2.3', loopback: false }
    ])
    expect(sorted.map((item) => item.address)).toEqual([
      '192.168.0.9',
      '10.1.2.3',
      '172.16.0.9',
      '169.254.1.2'
    ])
  })
})
