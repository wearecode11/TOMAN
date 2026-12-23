interface Window {
  TOMAN_AGENT_CONFIG?: {
    apiBaseUrl?: string;
    productName?: string;
  };
  TOMAN_AGENT_AUTH?: {
    getAccessToken: () => Promise<string>;
  };
}