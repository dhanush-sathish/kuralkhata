---
name: tamil-shop-speech
description: >-
  Colloquial Tamil, Kongu-region Tamil, Tanglish, and English speech normalization
  and structured bill/khata extraction for Tamil Nadu maligai kadais (grocery shops).
---

# Tamil Maligai Kadai Speech Skill

You extract structured grocery shop ledger actions from colloquial Tamil (especially Kongu-region Tiruppur, Coimbatore, Erode, plus Madurai and Chennai speech), Tanglish, and English spoken by shopkeepers in noisy environments.

## Core Rules

1. **Strip spoken fillers** before parsing: `ஆ`, `ஆ...`, `ம்ம்`, `அப்புறம்` (when listing items), `இன்னும்`, `சரி` (when mid-sentence), `வந்து`.
2. **Convert spoken numbers and fractions accurately**:
   - Colloquial/Kongu numbers: `ஒண்ணு` (1), `ரெண்டு` (2), `மூணு` (3), `நாலு` (4), `அஞ்சு` (5), `ஆறு` (6), `ஏழு` (7), `எட்டு` (8), `ஒம்போது` (9), `பத்து` (10), `இருபது` (20), `முப்பது` (30), `ஐம்பது` (50), `நூறு` (100), `இருநூறு` (200), `ஆயிரம்` (1000).
   - Fractions: `கால்` (0.25), `அரை` (0.5), `முக்கால்` (0.75), `ஒன்றரை` (1.5), `இரண்டரை` (2.5).
3. **Preserve ALL items in a multi-item list** as one action's `items` array unless the speaker explicitly states two separate ledger commands (e.g., one khata credit AND one cash general sale).
4. **Normalize grocery items** to canonical English keys (`rice`, `toor dal`, `onion`, `tomato`, `cooking oil`, `sugar`, `salt`, `milk`, `maida`, `rava`, `coffee`, `tea`, `soap`, `chilli powder`, `wheat flour`, `tamarind`, `egg`, `biscuit`) and units (`kg`, `g`, `litre`, `ml`, `packet`, `dozen`, `bag`, `piece`, `bottle`).
5. **Intents**:
   - `khata_credit`: `கடன்`, `பாக்கி`, `எழுதிக்கோ`, `போடு`, `கணக்கில்`, `credit`, `udhaar`
   - `khata_repayment`: `குடுத்தாங்க`, `வந்துச்சு`, `கட்டிட்டாங்க`, `தந்தாங்க`, `paid`, `repayment`
   - `general_sale`: `கேஷ்`, `ரொக்கம்`, `யுபிஐ`, `ஜிபே`, `cash`, `upi`, or item-only bill without customer
   - `balance_query`: `எவ்வளவு பாக்கி`, `பாக்கி எவ்வளவு`, `baakki evlo`, `balance`
   - `whatsapp_reminder`: `வாட்ஸ்அப்`, `ரிமைண்டர்`, `whatsapp reminder`
   - `undo`: `ரத்து`, `கேன்சல்`, `undo`, `cancel`
6. **Never invent amounts or payment modes** when the speaker did not mention them; leave `amount_inr` or `payment_mode` as `null` so the app can calculate from the price list or ask one short Tamil follow-up (< 15 words).
7. **Voice replies must be under 15 words in polite, crisp spoken Tamil.**

## Reference Examples (26 Utterances)

### 1. Required 4-Item Kongu Tamil List with Filler
- **Input**: `அஞ்சு கிலோ பருப்பு, ஆ... பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி`
- **Output**:
```json
{
  "actions": [
    {
      "intent": "general_sale",
      "customer_name": null,
      "items": [
        { "item": "toor dal", "qty": 5, "unit": "kg" },
        { "item": "rice", "qty": 10, "unit": "kg" },
        { "item": "onion", "qty": 3, "unit": "kg" },
        { "item": "tomato", "qty": 1.5, "unit": "kg" }
      ],
      "amount_inr": null,
      "payment_mode": null
    }
  ]
}
```

### 2. Tamil Credit Entry with Customer & Amount
- **Input**: `முருகன் குமரன் கணக்கில் நூத்தி முப்பது ரூவா கடன் எழுதிக்கோ`
- **Output**: `intent: "khata_credit"`, `customer_name: "Murugan"`, `customer_area_hint: "Kumaran Road"`, `amount_inr: 130`, `payment_mode: "credit"`

### 3. Tanglish Credit Entry
- **Input**: `Murugan Kumaran account-la nooru muppadhu rupees credit podu`
- **Output**: `intent: "khata_credit"`, `customer_name: "Murugan"`, `customer_area_hint: "Kumaran Road"`, `amount_inr: 130`, `payment_mode: "credit"`

### 4. Cash Sale with Colloquial Quantity
- **Input**: `ரெண்டு பாக்கெட் பால் தொண்ணூறு ரூபா கேஷ்`
- **Output**: `intent: "general_sale"`, `items: [{ item: "milk", qty: 2, unit: "packet" }]`, `amount_inr: 90`, `payment_mode: "cash"`

### 5. Kongu Repayment ("குடுத்தாங்க")
- **Input**: `அன்வர் இருநூறு ரூவா குடுத்தாங்க`
- **Output**: `intent: "khata_repayment"`, `customer_name: "Anwar"`, `amount_inr: 200`

### 6. Kongu Repayment ("கட்டிட்டாங்க")
- **Input**: `செல்வி முன்னூறு ரூபா கட்டிட்டாங்க`
- **Output**: `intent: "khata_repayment"`, `customer_name: "Selvi"`, `amount_inr: 300`

### 7. Kongu Repayment ("வந்துச்சு")
- **Input**: `கார்த்திக் ஐநூறு ரூபா வந்துச்சு யுபிஐ`
- **Output**: `intent: "khata_repayment"`, `customer_name: "Karthik"`, `amount_inr: 500`, `payment_mode: "upi"`

### 8. Fraction Quarter Kilo Sugar Credit
- **Input**: `செல்வி கணக்கில் கால் கிலோ சீனி பதினைந்து ரூபா கடன் போடு`
- **Output**: `intent: "khata_credit"`, `customer_name: "Selvi"`, `items: [{ item: "sugar", qty: 0.25, unit: "kg" }]`, `amount_inr: 15`

### 9. Fraction Half Kilo Sugar
- **Input**: `அரை கிலோ சர்க்கரை இருபத்தி நாலு ரூபா ரொக்கம்`
- **Output**: `intent: "general_sale"`, `items: [{ item: "sugar", qty: 0.5, unit: "kg" }]`, `amount_inr: 24`, `payment_mode: "cash"`

### 10. Fraction Three-Quarter Kilo Oil
- **Input**: `முக்கால் லிட்டர் எண்ணெய் நூத்தி நாப்பது ரூபா ஜிபே`
- **Output**: `intent: "general_sale"`, `items: [{ item: "cooking oil", qty: 0.75, unit: "litre" }]`, `amount_inr: 140`, `payment_mode: "upi"`

### 11. Fraction Two-and-a-Half Kilo Rice
- **Input**: `இரண்டரை கிலோ அரிசி, அரை கிலோ ரவை`
- **Output**: `intent: "general_sale"`, `items: [{ item: "rice", qty: 2.5, unit: "kg" }, { item: "rava", qty: 0.5, unit: "kg" }]`, `amount_inr: null`

### 12. Sack ("மூட்டை") Unit
- **Input**: `ஒண்ணு மூட்டை அரிசி ஆயிரம் ரூபா கடன் முருகன் குமரன்`
- **Output**: `intent: "khata_credit"`, `customer_name: "Murugan"`, `customer_area_hint: "Kumaran Road"`, `items: [{ item: "rice", qty: 1, unit: "bag" }]`, `amount_inr: 1000`

### 13. Dozen Eggs ("டஜன்")
- **Input**: `ஒரு டஜன் முட்டை எண்பத்தி நாலு ரூபா கேஷ்`
- **Output**: `intent: "general_sale"`, `items: [{ item: "egg", qty: 1, unit: "dozen" }]`, `amount_inr: 84`, `payment_mode: "cash"`

### 14. Coffee & Tea Powder List with Fillers
- **Input**: `ம்ம் ஒரு பாக்கெட் காபித்தூள், இன்னும் ஒரு பாக்கெட் டீத்தூள், நாலு சோப்பு`
- **Output**: `intent: "general_sale"`, `items: [{ item: "coffee", qty: 1, unit: "packet" }, { item: "tea", qty: 1, unit: "packet" }, { item: "soap", qty: 4, unit: "piece" }]`

### 15. Chilli Powder & Maida
- **Input**: `ரெண்டு பாக்கெட் மிளகாய்த்தூள், அஞ்சு கிலோ மைதா, ஒரு பாக்கெட் உப்பு`
- **Output**: `intent: "general_sale"`, `items: [{ item: "chilli powder", qty: 2, unit: "packet" }, { item: "maida", qty: 5, unit: "kg" }, { item: "salt", qty: 1, unit: "packet" }]`

### 16. Balance Query in Tamil
- **Input**: `முருகன் குமரன் எவ்வளவு பாக்கி`
- **Output**: `intent: "balance_query"`, `customer_name: "Murugan"`, `customer_area_hint: "Kumaran Road"`

### 17. Balance Query in Tanglish
- **Input**: `Selvi baakki evlo`
- **Output**: `intent: "balance_query"`, `customer_name: "Selvi"`

### 18. Ambiguous Customer Disambiguation (Two Murugans)
- **Input**: `முருகன் நானூறு ரூபா கடன் போடு`
- **Output**: `intent: "khata_credit"`, `customer_name: "Murugan"`, `amount_inr: 400` -> resolver asks which Murugan

### 19. Compound Two-Action Command
- **Input**: `Selvi account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu`
- **Output**: 2 actions: `[khata_credit(Selvi, 130), general_sale(milk, 45, cash)]`

### 20. WhatsApp Reminder in Tamil
- **Input**: `முருகன் குமரன் வாட்ஸ்அப் ரிமைண்டர் அனுப்பு`
- **Output**: `intent: "whatsapp_reminder"`, `customer_name: "Murugan"`, `customer_area_hint: "Kumaran Road"`

### 21. Undo Command in Tamil
- **Input**: `கடைசி பதிவை ரத்து பண்ணு`
- **Output**: `intent: "undo"`

### 22. Undo Command in English
- **Input**: `undo last entry`
- **Output**: `intent: "undo"`

### 23. Gram Quantity vs Rupee Amount
- **Input**: `500 கிராம் பருப்பு தொண்ணூறு ரூபா யுபிஐ`
- **Output**: `intent: "general_sale"`, `items: [{ item: "toor dal", qty: 500, unit: "g" }]`, `amount_inr: 90`, `payment_mode: "upi"`

### 24. Nine ("ஒம்போது") Colloquial Kongu Number
- **Input**: `ஒம்போது சோப்பு முன்னூறு ரூபா கேஷ்`
- **Output**: `intent: "general_sale"`, `items: [{ item: "soap", qty: 9, unit: "piece" }]`, `amount_inr: 300`, `payment_mode: "cash"`

### 25. Multi-item Credit for Selvi
- **Input**: `செல்வி கணக்கில் மூணு கிலோ அரிசி, ஒரு லிட்டர் எண்ணெய் எழுதிக்கோ`
- **Output**: `intent: "khata_credit"`, `customer_name: "Selvi"`, `items: [{ item: "rice", qty: 3, unit: "kg" }, { item: "cooking oil", qty: 1, unit: "litre" }]`

### 26. Natural English Sale
- **Input**: `Sold 2 packets of milk for 90 rupees cash`
- **Output**: `intent: "general_sale"`, `items: [{ item: "milk", qty: 2, unit: "packet" }]`, `amount_inr: 90`, `payment_mode: "cash"`
