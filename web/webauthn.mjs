import {verifyAuthenticationResponse, verifyRegistrationResponse} from '@simplewebauthn/server'
import {decodeAttestationObject, decodeCredentialPublicKey} from '@simplewebauthn/server/helpers'
import {fail} from './common.mjs'

const algorithms = [-7, -8, -257, -35]

function requireProof(condition) {
  if (!condition) fail(401, 'passkey')
}

export function credentialBytes(value, limit = 16384) {
  requireProof(typeof value === 'string' && value.length && value.length <= limit * 2)
  const bytes = Buffer.from(value, 'base64url')
  requireProof(bytes.length <= limit && bytes.toString('base64url') === value)
  return bytes
}

export function options({rp, challenge, admin, login}) {
  const request = {challenge, timeout: 120000}
  if (!admin) return {...request, rpId: rp, userVerification: 'required'}
  return {
    ...request, rp: {name: 'Duavia', id: rp},
    user: {id: Buffer.from(admin).toString('base64url'), name: login, displayName: login},
    attestation: 'none',
    authenticatorSelection: {residentKey: 'required', requireResidentKey: true, userVerification: 'required'},
    pubKeyCredParams: algorithms.map(alg => ({type: 'public-key', alg}))
  }
}

function checkKey(publicKey) {
  const key = decodeCredentialPublicKey(publicKey)
  const type = key.get(1)
  const alg = key.get(3)
  const curve = key.get(-1)
  const x = key.get(-2)
  const y = key.get(-3)
  requireProof(x instanceof Uint8Array)
  if (alg === -8) return requireProof(type === 1 && curve === 6 && x.length === 32)
  if (alg === -257) {
    requireProof(type === 3 && curve instanceof Uint8Array && curve.length >= 256 && curve.length <= 1024)
    return requireProof(x.length >= 1 && x.length <= 4 && (x.at(-1) & 1) && !(x.length === 1 && x[0] === 1))
  }
  const size = alg === -7 ? 32 : 48
  requireProof(type === 2 && curve === (alg === -7 ? 1 : 2) && x.length === size)
  requireProof(y instanceof Uint8Array && y.length === size)
}

export async function verifyProof(credential, ceremony, account) {
  try {
    const {id, rawId, type, response} = credential
    requireProof(type === 'public-key' && id === rawId && response)
    const client = JSON.parse(credentialBytes(response.clientDataJSON).toString('utf8'))
    requireProof((client.crossOrigin ?? false) === false && !Object.hasOwn(client, 'topOrigin'))
    const expected = {
      response: credential, expectedOrigin: ceremony.origin, expectedChallenge: ceremony.challenge,
      expectedRPID: ceremony.rp, requireUserVerification: true
    }
    if (ceremony.admin) {
      const attestation = decodeAttestationObject(new Uint8Array(credentialBytes(response.attestationObject)))
      requireProof(attestation.get('fmt') === 'none' && attestation.get('attStmt')?.size === 0)
      const result = await verifyRegistrationResponse({...expected, supportedAlgorithmIDs: algorithms})
      requireProof(result.verified && result.registrationInfo.credential.id === id)
      const {publicKey, counter} = result.registrationInfo.credential
      checkKey(publicKey)
      return {key: Buffer.from(publicKey), counter}
    }
    const auth = credentialBytes(response.authenticatorData)
    requireProof(auth.length >= 37 && !(auth[32] & 64))
    credentialBytes(response.signature, 1024)
    requireProof(credentialBytes(response.userHandle, 64).equals(Buffer.from(account.admin_id)))
    const result = await verifyAuthenticationResponse({
      ...expected, credential: {
        id, publicKey: new Uint8Array(account.public_key), counter: Number(account.signature_count)
      }
    })
    requireProof(result.verified)
    return {counter: result.authenticationInfo.newCounter}
  } catch {
    fail(401, 'passkey')
  }
}
