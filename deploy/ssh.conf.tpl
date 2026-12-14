Host steward-prod
  HostName {{ op://Steward/Production/hostname }}
  User {{ op://Steward/Production/username }}
  Port {{ op://Steward/Production/port }}
  StrictHostKeyChecking yes
  ForwardAgent no
  IdentitiesOnly yes
  IdentityFile ~/.ssh/steward-prod.pub
Host steward-legacy
  HostName {{ op://Steward/NodeRED/hostname }}
  User {{ op://Steward/NodeRED/username }}
  Port {{ op://Steward/NodeRED/port }}
  StrictHostKeyChecking yes
  ForwardAgent no
  IdentitiesOnly yes
  IdentityFile ~/.ssh/steward-legacy.pub
