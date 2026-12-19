// Pide a Oracle Cloud el servidor gratis (Ampere A1, "Always Free") hasta conseguirlo.
// Uso:  npm install  y luego  npm start
// Necesita ~/.oci/config (llave API de la cuenta) y la llave pública SSH en ~/.ssh/adopcion_oracle.pub.
// Solo usa recursos "Always Free": 1 red virtual, 1 máquina A1 (máximo 2 CPU / 12 GB) y 50 GB de disco.
import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as common from 'oci-common';
import * as core from 'oci-core';
import * as identity from 'oci-identity';

const NAME = 'adopcion';
const SHAPE = 'VM.Standard.A1.Flex';
const SIZES = [{ ocpus: 2, memoryInGBs: 12 }, { ocpus: 1, memoryInGBs: 6 }];
// Oracle limita la frecuencia de pedidos (error 429): un solo pedido cada 2,5 minutos, alternando tamaños.
const WAIT_SECONDS = Number(process.env.ESPERA_SEGUNDOS ?? 150);
// En GitHub Actions cada ejecución dura como máximo DURACION_MINUTOS y luego se lanza la siguiente.
const DEADLINE = process.env.DURACION_MINUTOS ? Date.now() + Number(process.env.DURACION_MINUTOS) * 60_000 : Infinity;
const LOG = join(import.meta.dirname, 'reintento.log');
const STATUS = join(import.meta.dirname, 'ESTADO.txt');

function log(message) {
  const line = `${new Date().toLocaleString('es-CL', { timeZone: 'America/Santiago' })}  ${message}`;
  console.log(line);
  appendFileSync(LOG, line + '\n');
}

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

const provider = new common.ConfigFileAuthenticationDetailsProvider();
const tenancy = provider.getTenantId();
const compute = new core.ComputeClient({ authenticationDetailsProvider: provider });
const network = new core.VirtualNetworkClient({ authenticationDetailsProvider: provider });
const ids = new identity.IdentityClient({ authenticationDetailsProvider: provider });
const sshKey = readFileSync(join(homedir(), '.ssh', 'adopcion_oracle.pub'), 'utf8').trim();

// Al primer arranque: abre los puertos web en el firewall de Ubuntu e instala Docker.
const cloudInit = `#!/bin/bash
iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
iptables -I INPUT 6 -m state --state NEW -p udp --dport 443 -j ACCEPT
netfilter-persistent save
curl -fsSL https://get.docker.com | sh
usermod -aG docker ubuntu
`;

async function ensureNetwork() {
  const vcns = (await network.listVcns({ compartmentId: tenancy, displayName: `${NAME}-red` })).items
    .filter((v) => v.lifecycleState === 'AVAILABLE');
  let vcn = vcns[0];
  if (!vcn) {
    log('Creando la red virtual…');
    vcn = (await network.createVcn({ createVcnDetails: { compartmentId: tenancy, cidrBlocks: ['10.0.0.0/16'], displayName: `${NAME}-red`, dnsLabel: NAME } })).vcn;
    await sleep(5);
  }

  let igw = (await network.listInternetGateways({ compartmentId: tenancy, vcnId: vcn.id })).items[0];
  if (!igw) {
    igw = (await network.createInternetGateway({ createInternetGatewayDetails: { compartmentId: tenancy, vcnId: vcn.id, isEnabled: true, displayName: `${NAME}-internet` } })).internetGateway;
  }
  await network.updateRouteTable({
    rtId: vcn.defaultRouteTableId,
    updateRouteTableDetails: { routeRules: [{ destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: igw.id }] },
  });

  const tcp = (port) => ({ protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: port, max: port } } });
  await network.updateSecurityList({
    securityListId: vcn.defaultSecurityListId,
    updateSecurityListDetails: {
      egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }],
      ingressSecurityRules: [
        tcp(22), tcp(80), tcp(443),
        { protocol: '17', source: '0.0.0.0/0', udpOptions: { destinationPortRange: { min: 443, max: 443 } } },
        { protocol: '1', source: '0.0.0.0/0', icmpOptions: { type: 3, code: 4 } },
      ],
    },
  });

  let subnet = (await network.listSubnets({ compartmentId: tenancy, vcnId: vcn.id })).items.find((s) => s.lifecycleState === 'AVAILABLE');
  if (!subnet) {
    subnet = (await network.createSubnet({ createSubnetDetails: { compartmentId: tenancy, vcnId: vcn.id, cidrBlock: '10.0.0.0/24', displayName: `${NAME}-publica`, dnsLabel: 'publica', prohibitPublicIpOnVnic: false } })).subnet;
    await sleep(5);
  }
  return subnet;
}

async function ubuntuImage() {
  const images = (await compute.listImages({
    compartmentId: tenancy, operatingSystem: 'Canonical Ubuntu', operatingSystemVersion: '24.04',
    shape: SHAPE, sortBy: core.requests.ListImagesRequest.SortBy.Timecreated, sortOrder: core.requests.ListImagesRequest.SortOrder.Desc,
  })).items;
  if (!images.length) throw new Error('No encontré la imagen de Ubuntu 24.04 para ARM.');
  return images[0];
}

async function existing() {
  const list = (await compute.listInstances({ compartmentId: tenancy, displayName: NAME })).items;
  return list.find((i) => !['TERMINATED', 'TERMINATING'].includes(i.lifecycleState));
}

async function publicIp(instanceId) {
  const attachments = (await compute.listVnicAttachments({ compartmentId: tenancy, instanceId })).items;
  for (const a of attachments) {
    if (!a.vnicId) continue;
    const vnic = (await network.getVnic({ vnicId: a.vnicId })).vnic;
    if (vnic.publicIp) return vnic.publicIp;
  }
  return null;
}

async function finish(instance) {
  log(`Servidor conseguido (${instance.lifecycleState}). Esperando que encienda…`);
  for (let i = 0; i < 60; i++) {
    const current = (await compute.getInstance({ instanceId: instance.id })).instance;
    if (current.lifecycleState === 'RUNNING') {
      const ip = await publicIp(current.id);
      const text = `LISTO: servidor "${NAME}" encendido. Dirección IP pública: ${ip}\n`;
      writeFileSync(STATUS, text);
      log(text.trim());
      return;
    }
    await sleep(10);
  }
  log('El servidor existe pero aún no enciende; revisar en la consola de Oracle.');
}

const MICRO = 'VM.Standard.E2.1.Micro';
let microDone = false;

async function tryMicro(subnet, ad) {
  if (microDone) return;
  const list = (await compute.listInstances({ compartmentId: tenancy, displayName: `${NAME}-micro` })).items;
  if (list.some((i) => !['TERMINATED', 'TERMINATING'].includes(i.lifecycleState))) { microDone = true; return; }
  const image = (await compute.listImages({ compartmentId: tenancy, operatingSystem: 'Canonical Ubuntu', operatingSystemVersion: '24.04', shape: MICRO,
    sortBy: core.requests.ListImagesRequest.SortBy.Timecreated, sortOrder: core.requests.ListImagesRequest.SortOrder.Desc })).items[0];
  // 1 GB de memoria: se agregan 4 GB de memoria de intercambio en disco.
  const microInit = cloudInit.replace('#!/bin/bash\n', '#!/bin/bash\nfallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo "/swapfile none swap sw 0 0" >> /etc/fstab\n');
  try {
    await compute.launchInstance({ launchInstanceDetails: {
      compartmentId: tenancy, availabilityDomain: ad, displayName: `${NAME}-micro`, shape: MICRO,
      sourceDetails: { sourceType: 'image', imageId: image.id, bootVolumeSizeInGBs: 50 },
      createVnicDetails: { subnetId: subnet.id, assignPublicIp: true },
      metadata: { ssh_authorized_keys: sshKey, user_data: Buffer.from(microInit).toString('base64') },
    } });
    microDone = true;
    log('¡Conseguida la máquina pequeña (provisoria)! Sigo buscando la grande.');
  } catch (error) {
    if (!/capacity/i.test(String(error?.message))) log(`Máquina pequeña: ${error?.message ?? error}`);
  }
}

async function main() {
  const found = await existing();
  if (found) return finish(found);

  const subnet = await ensureNetwork();
  const image = await ubuntuImage();
  const domains = (await ids.listAvailabilityDomains({ compartmentId: tenancy })).items.map((d) => d.name);
  log(`Red lista. Imagen: ${image.displayName}. Zonas: ${domains.join(', ')}. Empiezo a pedir el servidor.`);
  writeFileSync(STATUS, 'Buscando servidor gratis… (ver reintento.log)\n');

  for (let attempt = 1; ; attempt++) {
    for (const ad of domains) {
      for (const size of process.env.UNA_VEZ === '1' ? SIZES : [SIZES[attempt % SIZES.length]]) {
        try {
          const { instance } = await compute.launchInstance({
            launchInstanceDetails: {
              compartmentId: tenancy, availabilityDomain: ad, displayName: NAME, shape: SHAPE,
              shapeConfig: size,
              sourceDetails: { sourceType: 'image', imageId: image.id, bootVolumeSizeInGBs: 50 },
              createVnicDetails: { subnetId: subnet.id, assignPublicIp: true },
              metadata: { ssh_authorized_keys: sshKey, user_data: Buffer.from(cloudInit).toString('base64') },
            },
          });
          log(`¡Conseguido en el intento ${attempt}! ${size.ocpus} CPU / ${size.memoryInGBs} GB en ${ad}.`);
          return finish(instance);
        } catch (error) {
          const msg = String(error?.message ?? error);
          if (/capacity/i.test(msg)) continue;
          if (error?.statusCode === 429) {
            if (process.env.UNA_VEZ === '1') { log('Oracle pide ir más lento; se reintenta en la próxima ejecución.'); return; }
            log('Oracle pide ir más lento; espero 5 minutos.'); await sleep(300); continue;
          }
          if (/LimitExceeded|limit/i.test(msg)) { log(`Límite de la cuenta: ${msg}`); continue; }
          log(`Error inesperado: ${msg}`);
        }
      }
    }
    // Mientras no aparezca la grande, también se pide la máquina gratis pequeña (AMD, 1 GB) como servidor provisorio.
    if (attempt % 3 === 0) { await sleep(30); await tryMicro(subnet, domains[0]); }
    // En GitHub Actions (UNA_VEZ=1) cada ejecución hace un solo intento; el horario lo repite.
    if (process.env.UNA_VEZ === '1') { log('Sin capacidad en este intento.'); return; }
    if (Date.now() > DEADLINE) { log(`Fin de esta ejecución tras ${attempt} intentos; sigue la próxima.`); return; }
    if (attempt % 12 === 1) log(`Intento ${attempt}: sin capacidad todavía. Sigo probando cada ${WAIT_SECONDS} s.`);
    await sleep(WAIT_SECONDS);
  }
}

// Una llave recién creada tarda unos minutos en servir para todo: ante errores pasajeros se reintenta.
for (;;) {
  try {
    await main();
    break;
  } catch (e) {
    const transient = e?.statusCode === 401 || e?.statusCode === 429 || (e?.statusCode ?? 500) >= 500;
    log(`${transient ? 'Error pasajero' : 'Se detuvo'}: ${e?.message ?? e}`);
    if (!transient) process.exit(1);
    await sleep(60);
  }
}
