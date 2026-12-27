# sowel-plugin-smart-life

Sowel integration for **Smart Life / Tuya** devices. Made for plugs and thermostats. You choose how to reach
them: through the Tuya cloud, with a QR code scanned with the app or your own Tuya developer project, or over
the local network.

For the dé EV charger, see [sowel-plugin-tuya](https://github.com/mchacher/sowel-plugin-tuya).

## Setup

In Sowel, open **Connections > Add** and choose **Smart Life / Tuya**.

Pair the devices with the Smart Life or Tuya Smart app, as usual. Then choose a way to reach them. The local network can be added to either sign-in, or used alone.

| | QR code | Developer project | Local network |
| --- | --- | --- | --- |
| Setup | Short | Longer: a Tuya developer account | An address per device, and its key when used alone |
| Devices | All | All | Two models for now, see below |
| Limit | Uses Home Assistant's identifier: Tuya may block it at any time | Free trial, to extend about every six months | One local connection per device |
| Changes | Live | Within three minutes | Live |
| Power of a plug | Now and then | Now and then | Live |
| Energy (`energy`, Wh) | Yes | No | Yes |

### With the QR code

1. In the app, note the **User Code**: Me > settings > Account and Security.
2. On a computer with Node.js 20 or later:

   ```bash
   git clone https://github.com/luca95b/sowel-plugin-smart-life.git
   cd sowel-plugin-smart-life
   npm install
   npm run login -- <user code>
   ```

   Scan the QR code with the app and confirm. The command prints a session code.

3. In Sowel, paste it in the **Session code** setting and start the integration.

The session code gives access to your devices: keep it private. Sowel renews it by itself, so the
one you pasted stops working elsewhere.

### With your own developer project

1. On [platform.tuya.com](https://platform.tuya.com), create an account, then a cloud project in the data
   center of your app account. Keep the **IoT Core** service it proposes.
2. In the project, **Devices > Link App Account**: scan the QR code with the app. Allow control of the
   devices, not only reading.
3. In Sowel, fill in **Access ID**, **Access Secret** and **Data center**, and start the integration. They
   win over a session code; empty them to go back to it.

When Tuya answers that the service has expired, extend the trial of IoT Core in the project. The trial
allows about 26,000 requests a month and the control of 10 devices; Sowel makes about 15,000, plus three
for each order.

### Over the local network

Supported for now, tested on protocol 3.3:

- one-socket metering plugs with on/off, current, power and voltage on data points 1, 18, 19 and 20;
- the LEDLUX "Smart boiler" thermostat.

Give each device a fixed address in your router, then list them in **Local devices**, separated by commas:

```
Kitchen plug = <its IP address>, Bedroom thermostat = <its IP address>
```

Add `3.4` or `3.5` after the address of a device that speaks another protocol version.

- **With a sign-in**, use the names of the app. The keys come from your account. A device takes its values
  and orders locally, and falls back to the cloud when it does not answer. What only the cloud gives, such
  as a thermostat's `mode`, still comes from there.
- **Alone**, use the Tuya device ids instead of the names, and fill in **Local keys**: one per device, in the
  same order, separated by spaces. Both are in a Tuya developer project. Sowel then makes no request to Tuya.
  A device paired again has a new key.

The devices themselves keep talking to Tuya's servers, whatever Sowel does, unless your router stops them.
Close other programs that use the local connection of the same device.

## What Sowel gets

- **Plugs**: on/off, and power, current and voltage when the plug measures them.
- **Thermostats**: temperature, setpoint, on/off, and the operating mode or the preset (`mode`).
- **Any other device**: its on/off, numeric and list values, as generic data.

Some thermostats declare a 0.1 °C step to Tuya but only apply 0.5 or 1. The plugin compares each
setpoint sent with the one the device settles on, and learns the real step at the first difference.
That first order is reported as not confirmed by Sowel; the next ones move by the right step.

With the QR code, changes arrive live and everything is read again every ten minutes. With a developer
project, everything is read every three minutes and right after an order.

Through the cloud, many plugs send their power only now and then, and their energy every half hour. The energy is the
reliable figure: Sowel gets each increment (`energy`, Wh) at the half hour it covers. What a plug
measures while Sowel is off is lost. The power reads 0 W when the plug is off, and is unknown after it
is switched back on, until the plug measures again. Do not run a recipe that decides on the power
(appliance cycle, runtime guard, solar surplus) on a plug reached through the cloud.

## Limits

- With a developer project, Tuya sends no live message: a change made in the app or in another system
  shows in Sowel within three minutes, and an order is confirmed after one to ten seconds. Reading more
  often would use up the free trial. The plugs' energy is not counted: Tuya only gives the last
  increment, and two equal ones cannot be told apart. The QR code login has neither limit.
- The QR code login uses the public client identifier of Home Assistant's integration: Tuya has no
  self-service way to get another one, and may close it.
- Lights' colours, cameras and Tuya scenes are not supported.
- A device that Tuya refuses to describe is skipped, with a warning in the logs, and asked for again later.
- A device renamed in the app keeps its first name in Sowel; rename it there.

## Development

`npm test`, `npm run build`.

## License

AGPL-3.0. The local connection is adapted from
[sowel-plugin-tuya](https://github.com/mchacher/sowel-plugin-tuya) by mchacher (AGPL-3.0), and the
thermostat's data points come from [tuya-local](https://github.com/make-all/tuya-local). The cloud protocol
is ported from
[tuya-device-sharing-sdk](https://github.com/tuya/tuya-device-sharing-sdk) (MIT, see
`THIRD-PARTY-NOTICES`). Not affiliated with Tuya or Home Assistant.
