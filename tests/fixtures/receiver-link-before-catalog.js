// Legacy receiver-link handler from c368283; used to prove discovery cannot stop a test.
  functions.receiverLink = {
    async process(message, remoteAddress, conn) {
      const auth = await checkAuth(message)
      if (typeof auth === 'object') return auth
      const owner = tokens[message.token] || apps[message.token]
      const id = message.receiverID
      if (!owner || owner.conn !== conn || !Number.isInteger(id) || !target[id] || !owner.streams.includes(id)) return { statusCode: 1, message: 'Receiver link requires its owning control connection' }
      if (message.version !== 1 || typeof message.enabled !== 'boolean') return {statusCode:1,message:'Unsupported receiver link request'}
      if (!message.enabled) { receiverLinks.stop(id); return {statusCode:0,version:1} }
      if (typeof message.simulation !== 'boolean' || typeof message.adaptive !== 'boolean' || !Number.isFinite(message.capacityBps) || message.capacityBps<32000 || message.capacityBps>100000000 || !Number.isInteger(message.profile) || !receiverLinks.supportsProfile(message.profile) || !Number.isInteger(message.seed) || message.seed<1 || message.seed>1000000) return {statusCode:1,message:'Invalid receiver link parameters'}
      receiverLinks.configure(id,{simulation:message.simulation,adaptive:message.adaptive,capacityBps:message.capacityBps,profile:message.profile,seed:message.seed})
      return {statusCode:0,version:1,scope:'receiver-total',leaseMs:5000}
    }
  }

